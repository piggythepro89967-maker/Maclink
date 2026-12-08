# What was tested — and what was not

Be skeptical of any remote-desktop project that says “works” without saying where it ran. Here is the exact status.

## Verified (automated, run during development)
**Server unit/HTTP tests** (`cd server && npm test`, 20 tests): password hashing; session signing/expiry/revocation; one-time + expiring pairing codes; code-guess rate limiting; device auth (right/wrong/revoked token); session request→accept→signal relay; deny; timeout; agent-disconnect and viewer-disconnect teardown; hijack attempts by a second viewer; token-hash-at-rest; login rate limit; cookie flags; origin checks; CSP headers; path traversal; fail-fast on missing secrets; TURN credential derivation.

**Mac-agent logic tests** (`cd mac-agent && npm test`, 7 tests): input validation and coordinate mapping, key-code mapping (incl. prototype-key rejection), helper protocol, https-only server URLs, token encrypted at rest. (Run with plain Node — no Electron/macOS needed.)

**Real-browser end-to-end** (`cd server && npm run test:e2e`, 35 checks, headless Chromium): the real server and the real website, plus a stand-in “Mac” page that performs genuine WebRTC with an animated canvas stream. Covered: login/logout, cookie flags, refused unauthenticated socket, pairing (wrong code, one-time code, code reuse), device list, consent flow, live changing video, resolution readout, quality indicator, mouse move/click/double-click/right-click/scroll, keyboard + Ctrl→⌘ remap, quality switching, fullscreen, auto-reconnect after the Mac drops off the network and after a peer-connection drop (using saved credentials), Disconnect, deny, wrong-token rejection, revoke, no console/CSP errors.
*Caveat:* the sandbox had no internet, so the E2E test used a small WebSocket shim (`server/test/ws-shim`) instead of the npm `ws` package. The server code is unchanged, but `ws` itself was **not** exercised here.

## NOT tested (needs your hardware) — treat as unverified
1. **Real macOS screen capture** (Electron `getUserMedia` desktop source, permission prompts).
2. **Real input injection**: the Swift helper was written but **never compiled or run** (no macOS here). Scroll direction, modifier handling and double-click behaviour are unverified.
3. The Electron app itself: tray menu, pairing window, consent dialog, Keychain storage, launch-at-login.
4. Deployment on Render, and behavior over real internet/NAT/TURN.
5. The actual Acer Chromebook / ChromeOS (Keyboard Lock, shortcut interception) — only desktop Chromium was used.
6. Long sessions, high-DPI/Retina scaling, multiple displays (primary only by design).

## Manual acceptance checklist (do this on your Mac + Chromebook)
- [ ] `npm install` in `mac-agent` finishes and creates `bin/input-helper`
- [ ] Menu-bar icon appears; permission prompts appear and, once granted, “Check permissions” shows both granted
- [ ] Pair with a code; the code fails on second use
- [ ] Chromebook: Connect → Allow dialog appears → desktop visible, text readable
- [ ] Mouse lands exactly where the pointer is (check all four screen corners)
- [ ] Click, double-click (opens a folder), right-click, drag a window, scroll a web page (flip scroll if reversed)
- [ ] Type text; ⌘-shortcuts via Ctrl; Space/Enter/arrows/Backspace/Delete
- [ ] Switch apps (⌘Tab via fullscreen), open Spotlight (⌘Space)
- [ ] Turn Wi-Fi off on the Mac for ~10 s, back on → session resumes without re-pairing
- [ ] Disconnect button and “Stop sharing now” both end control instantly
- [ ] Removing the device on the site makes the Mac drop to “Not paired”
If anything fails, the first things to check are the Accessibility permission and TURN (see SETUP.md).
