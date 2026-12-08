# MacLink — control your Mac from a Chromebook (browser)

* `/server`    Node.js: login, one-time pairing, WebRTC signaling (WebSockets). Hosted on Render.
* `/web`       The website (login, dashboard, live viewer). Served by the server.
* `/mac-agent` Electron menu-bar app + Swift input helper that runs on your Mac and dials *out* to the server.
* `/docs`      SETUP.md (install + Render), SECURITY.md, TESTING.md (what was and was not tested — read this).

Screen video and input go **peer-to-peer over WebRTC (DTLS-encrypted)**; the server only relays connection setup.
Nothing on your Mac listens on a port.
