//! Windows only: the Steamworks binding, and the surface Steam's overlay draws on.
//!
//! The page is presented by the webview's own process, which Steam's overlay does not draw in.
//! The app therefore keeps a transparent window of its own over the game window's client area,
//! with a Direct3D 11 swap chain it presents every vertical sync, and Steam draws its overlay
//! there (measured, docs/local-play.md section 2). The surface lets every click and key through
//! to the page until Steam reports the overlay open, holds the keyboard while it is open, and
//! gives it back to the game window when it closes. It asks Steam for the overlay only while it
//! presents frames over a game window that is in front, and it takes the keyboard from the game
//! window alone, never from another program. Steam keeps its overlay open when the game window
//! under it closes, so the next game window's surface takes the keyboard as soon as it presents,
//! and the player closes the overlay there.

use std::{
    ffi::c_void,
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering},
        Arc, Mutex, PoisonError,
    },
    thread,
    time::Duration,
};

use monster_realm_desktop::OverlayGate;
use steamworks::{CallbackHandle, Client, GameOverlayActivated};
use windows::{
    core::{w, Error, Result, BOOL, PCWSTR},
    Win32::{
        Foundation::{
            COLORREF, E_FAIL, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, POINT, RECT, S_OK, WPARAM,
        },
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL},
            Direct3D11::{
                D3D11CreateDeviceAndSwapChain, ID3D11Device, ID3D11DeviceContext,
                ID3D11RenderTargetView, ID3D11Texture2D, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                D3D11_SDK_VERSION,
            },
            Dwm::DwmExtendFrameIntoClientArea,
            Dxgi::{
                Common::{
                    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_UNKNOWN, DXGI_MODE_DESC,
                    DXGI_SAMPLE_DESC,
                },
                IDXGIFactory, IDXGISwapChain, DXGI_MWA_NO_ALT_ENTER, DXGI_MWA_NO_WINDOW_CHANGES,
                DXGI_PRESENT, DXGI_SWAP_CHAIN_DESC, DXGI_SWAP_CHAIN_FLAG, DXGI_SWAP_EFFECT_DISCARD,
                DXGI_USAGE_RENDER_TARGET_OUTPUT,
            },
            Gdi::ClientToScreen,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Controls::MARGINS,
            Input::KeyboardAndMouse::SetFocus,
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetForegroundWindow,
                GetWindow, GetWindowLongPtrW, PostMessageW, RegisterClassW, SetForegroundWindow,
                SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GW_OWNER,
                LWA_ALPHA, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, WM_APP, WM_CLOSE,
                WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT, WS_POPUP,
                WS_VISIBLE,
            },
        },
    },
};

/// The surface's window class.
const CLASS: PCWSTR = w!("MonsterRealmOverlaySurface");

/// Posted to a surface when `HOLDER` changed, so that the keyboard changes hands on the thread
/// that owns the window. The message carries nothing: whoever posts it, the surface does what
/// `HOLDER` says.
const WM_OVERLAY: u32 = WM_APP + 1;

/// The handle of the surface that is to hold the keyboard, or zero: Steam reported its overlay
/// open and that surface presents frames. A surface writes its own handle here and clears no
/// other's.
static HOLDER: AtomicIsize = AtomicIsize::new(0);

/// Held while a surface decides `HOLDER` and posts `WM_OVERLAY`. Steam's callback thread and a
/// presenting thread each change their own fact and then decide; one at a time, the last of
/// them to decide has read both facts as they ended.
static DECIDING: Mutex<()> = Mutex::new(());

/// The two extended styles that let clicks and keys through the surface to the page.
const THROUGH: isize = (WS_EX_TRANSPARENT.0 | WS_EX_NOACTIVATE.0) as isize;

/// How long the presenting thread rests when it has nothing to present.
const REST: Duration = Duration::from_millis(16);

/// How long it waits before it makes Direct3D again after Direct3D failed.
const RETRY: Duration = Duration::from_secs(1);

/// Steam under `app_id`, or `None` when its client is not running: the app then runs without
/// it. Called before the app starts a thread: the binding sets environment variables.
pub fn connect(app_id: u32) -> Option<Client> {
    Client::init_app(app_id).ok()
}

/// The Steam client the app initialised, and the surface over the open game window.
pub struct Steam {
    client: Client,
    /// Holds what Steam last reported of its overlay: open or closed.
    gate: Arc<OverlayGate>,
    surface: Arc<Mutex<Option<Arc<Surface>>>>,
    /// Dropping it would remove the overlay callback.
    _overlay: CallbackHandle,
}

impl Steam {
    /// Start running Steam's callbacks, and follow its overlay opening and closing.
    pub fn new(client: Client, gate: Arc<OverlayGate>) -> Self {
        let surface: Arc<Mutex<Option<Arc<Surface>>>> = Arc::default();
        let overlay = {
            let gate = Arc::clone(&gate);
            let surface = Arc::clone(&surface);
            client.register_callback(move |event: GameOverlayActivated| {
                gate.set_open(event.active);
                if let Some(surface) = lock(&surface).as_ref() {
                    surface.hand_over();
                }
            })
        };
        let pump = client.clone();
        thread::spawn(move || loop {
            pump.run_callbacks();
            thread::sleep(REST);
        });
        Self {
            client,
            gate,
            surface,
            _overlay: overlay,
        }
    }

    /// Whether the overlay has somewhere to draw and the player is looking at it: a surface
    /// that presents frames over a game window in front. A request made at any other time would
    /// take the keyboard for nothing the player sees, or from another program.
    pub fn ready(&self) -> bool {
        lock(&self.surface)
            .as_ref()
            .is_some_and(|surface| surface.ready())
    }

    /// Ask Steam to open its overlay.
    pub fn open(&self) {
        self.client.friends().activate_game_overlay("friends");
    }

    /// A request was ignored: the surface decides again who holds the keyboard. It changes
    /// hands in one case: Steam's overlay is open and the page reported Shift+Tab, so the page
    /// holds the keyboard that the surface should hold (the player came back to the game window
    /// past the overlay).
    pub fn attend(&self) {
        if let Some(surface) = lock(&self.surface).as_ref() {
            surface.hand_over();
        }
    }

    /// Put a surface over the game window `owner` (its handle). Called on the thread that owns
    /// the window. Without a surface the game runs and the overlay has nowhere to draw.
    pub fn cover(&self, owner: isize) {
        match Surface::create(owner, Arc::clone(&self.gate)) {
            Ok(surface) => {
                let earlier = lock(&self.surface).replace(Arc::clone(&surface));
                if let Some(earlier) = earlier {
                    earlier.closed.store(true, Ordering::SeqCst);
                }
                // Steam's callback reached no surface, or the earlier one, until now.
                surface.hand_over();
            }
            Err(error) => eprintln!("the overlay surface was not made: {error}"),
        }
    }

    /// The game window moved or changed size: the surface goes with it.
    pub fn follow(&self) {
        if let Some(surface) = lock(&self.surface).as_ref() {
            surface.follow();
        }
    }

    /// The game window closed. Windows destroys the surface's window with its owner, and the
    /// presenting thread ends. An overlay that was open stays open to Steam, which reports no
    /// close, so what Steam last reported is kept for the next game window.
    pub fn uncover(&self) {
        if let Some(surface) = lock(&self.surface).take() {
            surface.closed.store(true, Ordering::SeqCst);
        }
    }
}

/// The value behind `mutex`, also after a thread panicked while holding it.
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the window's thread, the presenting thread and Steam's callback thread share of one
/// surface. Window handles are kept as integers: a handle is a name, valid on every thread.
struct Surface {
    window: isize,
    owner: isize,
    /// The size the swap chain is to have, as `pack` writes it.
    size: AtomicU64,
    /// The game window closed.
    closed: AtomicBool,
    /// The last frame was presented.
    presenting: AtomicBool,
    /// Holds what Steam last reported of its overlay.
    gate: Arc<OverlayGate>,
}

fn handle(raw: isize) -> HWND {
    HWND(raw as *mut c_void)
}

fn pack(width: i32, height: i32) -> u64 {
    let side = |length: i32| u64::from(u32::try_from(length).unwrap_or(0));
    side(width) << 32 | side(height)
}

/// Where `owner`'s client area is on the screen: left, top, width, height.
fn client_area(owner: HWND) -> (i32, i32, i32, i32) {
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    // SAFETY: both calls write only to the two locals, and fail without writing for a window
    // that is gone.
    unsafe {
        let _ = GetClientRect(owner, &mut rect);
        let _ = ClientToScreen(owner, &mut origin);
    }
    (
        origin.x,
        origin.y,
        rect.right - rect.left,
        rect.bottom - rect.top,
    )
}

impl Surface {
    /// A transparent window over `owner`'s client area that `owner` owns, so that it stays above
    /// it, hides with it and is destroyed with it, and a thread that presents to it.
    fn create(owner: isize, gate: Arc<OverlayGate>) -> Result<Arc<Self>> {
        let parent = handle(owner);
        let (left, top, width, height) = client_area(parent);
        // SAFETY: Win32 calls on the thread that owns `parent`, a live window. The class's
        // procedure is `procedure` below, and every pointer argument outlives its call.
        let window = unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let class = WNDCLASSW {
                lpfnWndProc: Some(procedure),
                hInstance: instance,
                lpszClassName: CLASS,
                ..Default::default()
            };
            // Zero when an earlier game window registered the class.
            RegisterClassW(&class);
            let window = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
                CLASS,
                w!("Monster Realm"),
                WS_POPUP | WS_VISIBLE,
                left,
                top,
                width,
                height,
                Some(parent),
                None,
                Some(instance),
                None,
            )?;
            let everywhere = MARGINS {
                cxLeftWidth: -1,
                cxRightWidth: -1,
                cyTopHeight: -1,
                cyBottomHeight: -1,
            };
            let glass = SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA)
                .and_then(|()| DwmExtendFrameIntoClientArea(window, &everywhere));
            if let Err(error) = glass {
                // A surface that is not transparent would hide the page.
                let _ = DestroyWindow(window);
                return Err(error);
            }
            window
        };
        let surface = Arc::new(Self {
            window: window.0 as isize,
            owner,
            size: AtomicU64::new(pack(width, height)),
            closed: AtomicBool::new(false),
            presenting: AtomicBool::new(false),
            gate,
        });
        let presented = Arc::clone(&surface);
        thread::spawn(move || presented.present());
        Ok(surface)
    }

    /// Move and size the surface to the owner's client area.
    fn follow(&self) {
        let (left, top, width, height) = client_area(handle(self.owner));
        self.size.store(pack(width, height), Ordering::SeqCst);
        // SAFETY: a call on a window handle; it fails for a window that is gone.
        unsafe {
            let _ = SetWindowPos(
                handle(self.window),
                None,
                left,
                top,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
            );
        }
    }

    /// Whether frames are presented and the game window is the window in front.
    fn ready(&self) -> bool {
        // SAFETY: the call takes no argument and returns a handle or null.
        let front = unsafe { GetForegroundWindow() };
        self.presenting.load(Ordering::SeqCst) && front == handle(self.owner)
    }

    /// Steam's overlay opened or closed, or this surface started or stopped presenting: the
    /// surface is to hold the keyboard exactly while the overlay is open over frames it presents.
    /// Tell the window's thread.
    fn hand_over(&self) {
        let _deciding = lock(&DECIDING);
        let holds = self.gate.is_open()
            && self.presenting.load(Ordering::SeqCst)
            && !self.closed.load(Ordering::SeqCst);
        if holds {
            HOLDER.store(self.window, Ordering::SeqCst);
        } else {
            // Only this surface's own claim is cleared.
            let _ = HOLDER.compare_exchange(self.window, 0, Ordering::SeqCst, Ordering::SeqCst);
        }
        // SAFETY: posting a message to a window handle; it fails for a window that is gone.
        unsafe {
            let _ = PostMessageW(Some(handle(self.window)), WM_OVERLAY, WPARAM(0), LPARAM(0));
        }
    }

    /// Present an empty, transparent frame every vertical sync until the game window closes.
    /// Direct3D is made and used on this thread alone.
    fn present(&self) {
        let mut renderer: Option<Renderer> = None;
        let mut failing = false;
        while !self.closed.load(Ordering::SeqCst) {
            let frame = self.frame(&mut renderer);
            let presented = matches!(frame, Ok(true));
            if self.presenting.swap(presented, Ordering::SeqCst) != presented {
                self.hand_over();
            }
            match frame {
                Ok(true) => failing = false,
                // A minimised or occluded window: no vertical sync was waited for, so rest
                // instead of spinning.
                Ok(false) => thread::sleep(REST),
                Err(error) => {
                    if !failing {
                        eprintln!("the overlay surface presents nothing: {error}");
                        failing = true;
                    }
                    thread::sleep(RETRY);
                }
            }
        }
        self.presenting.store(false, Ordering::SeqCst);
        self.hand_over();
    }

    /// One frame at the wanted size; `Ok(false)` when none was shown: a minimised window has no
    /// area to present to, and Direct3D reports an occluded one. After an error (no device, a
    /// lost device) the renderer is dropped, to be made again.
    fn frame(&self, renderer: &mut Option<Renderer>) -> Result<bool> {
        let size = self.size.load(Ordering::SeqCst);
        // A minimised window has no area to present to.
        if size >> 32 == 0 || size & 0xffff_ffff == 0 {
            return Ok(false);
        }
        let held = match renderer {
            Some(held) => held,
            None => renderer.insert(Renderer::new(handle(self.window), size)?),
        };
        let presented = held.resize(size).and_then(|()| held.frame());
        if presented.is_err() {
            *renderer = None;
        }
        presented
    }
}

/// The surface's window procedure: the keyboard hand-over, and a close passed on to the game.
///
/// SAFETY: Windows calls it on the thread that created the window with that window's handle.
unsafe extern "system" fn procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_OVERLAY => {
            let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
            let holding = style & THROUGH == 0;
            let holds = HOLDER.load(Ordering::SeqCst) == window.0 as isize;
            let owner = GetWindow(window, GW_OWNER).ok();
            let front = GetForegroundWindow();
            if holds {
                if !holding {
                    SetWindowLongPtrW(window, GWL_EXSTYLE, style & !THROUGH);
                }
                // The keyboard is taken from the game window alone. With another program in
                // front the surface only stops letting clicks through, and a click on the
                // overlay then gives it the keyboard.
                if owner == Some(front) {
                    let _ = SetForegroundWindow(window);
                    let _ = SetFocus(Some(window));
                }
            } else if holding {
                SetWindowLongPtrW(window, GWL_EXSTYLE, style | THROUGH);
                // Given back only by the surface that has it: the player may have left for
                // another program.
                if let (true, Some(owner)) = (front == window, owner) {
                    let _ = SetForegroundWindow(owner);
                }
            }
            LRESULT(0)
        }
        // A close sent to the surface closes the game window in its place.
        WM_CLOSE => {
            if let Ok(owner) = GetWindow(window, GW_OWNER) {
                let _ = PostMessageW(Some(owner), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(window, message, wparam, lparam),
    }
}

/// The swap chain on the surface's window and the view of its one buffer.
struct Renderer {
    swap_chain: IDXGISwapChain,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    /// `None` only while the buffer is being resized.
    target: Option<ID3D11RenderTargetView>,
    /// The buffer's size, as `pack` writes it.
    size: u64,
}

impl Renderer {
    fn new(window: HWND, size: u64) -> Result<Self> {
        let description = DXGI_SWAP_CHAIN_DESC {
            BufferDesc: DXGI_MODE_DESC {
                Width: (size >> 32) as u32,
                Height: size as u32,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                ..Default::default()
            },
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: 1,
            OutputWindow: window,
            Windowed: BOOL(1),
            SwapEffect: DXGI_SWAP_EFFECT_DISCARD,
            Flags: 0,
        };
        let mut swap_chain: Option<IDXGISwapChain> = None;
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        let mut level = D3D_FEATURE_LEVEL::default();
        // SAFETY: every pointer is to a local that outlives the call.
        unsafe {
            D3D11CreateDeviceAndSwapChain(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&description),
                Some(&mut swap_chain),
                Some(&mut device),
                Some(&mut level),
                Some(&mut context),
            )?;
        }
        let missing = || Error::from(E_FAIL);
        let mut renderer = Self {
            swap_chain: swap_chain.ok_or_else(missing)?,
            device: device.ok_or_else(missing)?,
            context: context.ok_or_else(missing)?,
            target: None,
            size,
        };
        // DXGI is not to watch the window's messages: no Alt+Enter to full screen on a
        // surface that holds the keyboard while the overlay is open. The surface serves
        // without it.
        // SAFETY: calls on the swap chain just made and the factory that made it.
        unsafe {
            if let Ok(factory) = renderer.swap_chain.GetParent::<IDXGIFactory>() {
                let _ = factory.MakeWindowAssociation(
                    window,
                    DXGI_MWA_NO_ALT_ENTER | DXGI_MWA_NO_WINDOW_CHANGES,
                );
            }
        }
        renderer.target = Some(renderer.view()?);
        Ok(renderer)
    }

    /// A view of the swap chain's buffer.
    fn view(&self) -> Result<ID3D11RenderTargetView> {
        let mut view: Option<ID3D11RenderTargetView> = None;
        // SAFETY: the buffer and the view pointer are live for the call.
        unsafe {
            let buffer: ID3D11Texture2D = self.swap_chain.GetBuffer(0)?;
            self.device
                .CreateRenderTargetView(&buffer, None, Some(&mut view))?;
        }
        view.ok_or_else(|| Error::from(E_FAIL))
    }

    /// Make the buffer `size`, when it is not.
    fn resize(&mut self, size: u64) -> Result<()> {
        if size == self.size {
            return Ok(());
        }
        // The buffer cannot change while a view of it is held or bound.
        self.target = None;
        // SAFETY: calls on this thread's own device context and swap chain.
        unsafe {
            self.context.OMSetRenderTargets(None, None);
            self.swap_chain.ResizeBuffers(
                1,
                (size >> 32) as u32,
                size as u32,
                DXGI_FORMAT_UNKNOWN,
                DXGI_SWAP_CHAIN_FLAG(0),
            )?;
        }
        self.target = Some(self.view()?);
        self.size = size;
        Ok(())
    }

    /// Clear the buffer to transparent and present it at the next vertical sync. `Ok(false)`
    /// when Direct3D reports the frame was not shown.
    fn frame(&self) -> Result<bool> {
        let Some(target) = &self.target else {
            return Ok(false);
        };
        // SAFETY: calls on this thread's own device context and swap chain.
        unsafe {
            self.context
                .OMSetRenderTargets(Some(&[Some(target.clone())]), None);
            self.context
                .ClearRenderTargetView(target, &[0.0, 0.0, 0.0, 0.0]);
            let presented = self.swap_chain.Present(1, DXGI_PRESENT(0));
            presented.ok()?;
            Ok(presented == S_OK)
        }
    }
}
