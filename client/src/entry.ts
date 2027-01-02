// entry.ts — the page's one module script (index.html). It takes a returned sign-in code off the
// address bar, and only then asks for the client.
//
// The document names no other module and preloads none, so the browser asks for no other chunk and
// for no wasm before this module has run: the code is off the address while they load, and stays
// off when one of them never does. A static import here loads before the code is taken, so there is
// one: net/bindTicket.ts, which takes the code and holds it for main.ts.
import './net/bindTicket';

// Not awaited: main.ts's chunk imports this one, and would wait for it for ever. A failed load is
// left unhandled, so the browser reports it.
void import('./main');
