//! What the Tauri app's Steamworks binding (the `steamworks` crate) gives under the Steam client:
//! a session ticket, a ticket for the Web API, and Steam Input. Neither app asks for these yet;
//! this reads whether the binding each would call can. Run with Steam running and signed in:
//!
//!   cargo run --release -- [app id]
//!
//! It prints lengths and counts only: never a ticket and never the account's id.

use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use steamworks::{Client, TicketForWebApiResponse};

fn main() {
    let app_id: u32 = std::env::args()
        .nth(1)
        .map_or(480, |text| text.parse().expect("an app id"));
    let client = match Client::init_app(app_id) {
        Ok(client) => client,
        Err(error) => {
            println!(
                r#"{{"binding":"steamworks (Rust)","error":{:?}}}"#,
                error.to_string()
            );
            std::process::exit(1);
        }
    };
    let user = client.user();
    let (_session, session_bytes) =
        user.authentication_session_ticket_with_steam_id(user.steam_id());

    // The Web API ticket arrives in a callback.
    let (sender, receiver) = mpsc::channel();
    let _callback = client.register_callback(move |answer: TicketForWebApiResponse| {
        let bytes = usize::try_from(answer.ticket_len).unwrap_or(0);
        let _ = sender.send(answer.result.map(|()| bytes));
    });
    let _web = user.authentication_session_ticket_for_webapi("monster-realm-shell-compare");
    let input = client.input();
    let input_initialised = input.init(false);
    let started = Instant::now();
    let mut web_api = None;
    // Steam lists controllers some frames after Steam Input starts: both probes read two seconds
    // on, and this one waits up to ten for the ticket.
    while started.elapsed() < Duration::from_secs(if web_api.is_some() { 2 } else { 10 }) {
        client.run_callbacks();
        if let Ok(answer) = receiver.try_recv() {
            web_api = Some(match answer {
                Ok(bytes) => bytes.to_string(),
                Err(error) => format!("{:?}", format!("failed: {error}")),
            });
        }
        thread::sleep(Duration::from_millis(50));
    }
    let web_api = web_api.unwrap_or_else(|| String::from("\"failed: no answer in 10 s\""));
    let mut handles = [0_u64; 16];
    let controllers = input.get_connected_controllers_slice(&mut handles);
    println!(
        r#"{{"binding":"steamworks (Rust)","appId":{app_id},"sessionTicketBytes":{},"webApiTicketBytes":{web_api},"inputInitialised":{input_initialised},"controllers":{controllers}}}"#,
        session_bytes.len()
    );
}
