# Using nscc web from your phone

> Part of the [nscc README](../README.md). The web server only listens on `127.0.0.1`; to reach it from another device you put a tunnel or a VPN in front of it. This guide covers four routes and how to pair a phone.

**Contents:** [Pick a route](#pick-a-route) · [A) Cloudflare named tunnel](#a-cloudflare-tunnel-with-your-own-domain-recommended) · [B) Quick tunnel](#b-cloudflare-quick-tunnel-no-account-no-domain) · [C) ngrok](#c-ngrok) · [D) Tailscale](#d-tailscale-private-vpn-nothing-public) · [Security](#security-when-exposed-to-the-internet)

## Pick a route

Pairing is the same for every route: open **Hubungkan HP** in the sidebar and scan the one-time QR code (valid 5 minutes, single use), or open the printed link that ends in `#t=<token>`.

| Route | Cost | Domain needed | Stable URL | Installable as PWA | Phone needs VPN app | Best for |
|---|---|---|---|---|---|---|
| **Cloudflare Tunnel (named)** | free + your domain | yes | yes | yes | no | daily use, the cleanest setup |
| **Cloudflare quick tunnel** | free | no | no (changes on restart) | yes, but re-install after each change | no | trying it out |
| **ngrok (free)** | free | no (1 free static domain) | yes | **no** (see note) | no | quick access in a browser tab |
| **Tailscale** | free | no | yes | yes | **yes** | private access, nothing exposed to the internet |

> **ngrok free plan and the PWA:** ngrok shows an interstitial warning page to browsers on free plans. Chrome's install check fetches `manifest.webmanifest`, the icon and `sw.js` without your approval cookie, receives that HTML page instead, and reports "this app cannot be installed". The site itself works fine in a tab (tap **Visit Site** once). A paid ngrok plan removes the page.

## A) Cloudflare Tunnel with your own domain (recommended)

You get a fixed address such as `https://nscc.example.com` that never changes, works as an installable app, and needs no VPN on the phone. Replace `example.com` below with your domain. Total time: about 15 minutes plus DNS propagation.

**Step 1: Create a free Cloudflare account** at https://dash.cloudflare.com/sign-up and verify your email.

**Step 2: Add your domain to Cloudflare**
1. In the dashboard click **Add a domain** (or open `dash.cloudflare.com` → **Domains** → **Onboard a domain**).
2. Enter your domain, e.g. `example.com`, and continue. Leave the AI/bot options at their defaults.
3. Choose the **Free** plan.
4. Cloudflare scans your existing DNS and shows a **Review your DNS records** page. Compare it with your current DNS provider's list (usually your registrar) and add anything missing, especially `A`, `AAAA`, `CNAME`, `MX` and `TXT` records. This matters if the domain already hosts a website or email.
5. For every record that belongs to an existing website or service, set **Proxy status** to **DNS only** (grey cloud) so nothing changes for it. Only turn proxying on if you know you want it. Firebase Hosting, for example, should stay DNS only.
6. Click **Continue to activation**. If a "not fully protected" warning appears, choose **I'll do this later**.
7. Cloudflare now shows two nameservers, such as `xxx.ns.cloudflare.com` and `yyy.ns.cloudflare.com`. Keep this page open or note them down.

**Step 3: Point the domain at Cloudflare (at your registrar)**
1. Log in where you bought the domain (Hostinger, Niagahoster, Namecheap, GoDaddy, and so on).
2. Open the domain's **DNS / Nameservers** page.
3. Choose **Change nameservers** (custom nameservers), replace the existing ones with the two from Cloudflare, and save. Remove the old nameservers; do not mix them.
4. Wait for propagation, from a few minutes up to 24 hours. Check progress with:
   ```bash
   dig +short NS example.com @1.1.1.1      # should list the two cloudflare.com names
   ```
   Cloudflare also sends an email, and the domain status changes from *Pending* to *Active*.
5. While waiting, confirm the existing website still opens. If something broke, a record is missing in step 2.4; add it in Cloudflare → **DNS** → **Records**.

> Moving nameservers moves *all* DNS for that domain to Cloudflare. If you do not want that for a domain that is in production, buy a cheap separate domain just for nscc and move only that one.

**Step 4: Install `cloudflared` and sign in** (once the domain is Active)
```bash
brew install cloudflared                 # other systems: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel login                 # opens a browser; choose your domain and click Authorize
```
This writes a certificate to `~/.cloudflared/cert.pem`.

**Step 5: Create the tunnel and its address**
```bash
cloudflared tunnel create nscc                          # creates the tunnel and a credentials file in ~/.cloudflared/
cloudflared tunnel route dns nscc nscc.example.com      # adds the DNS record nscc.example.com -> the tunnel
```
Pick any subdomain you like instead of `nscc`. Cloudflare adds the DNS record for you; you can check it in the dashboard under **DNS** → **Records**.

**Step 6: Run nscc through the tunnel**
```bash
npm run build
nscc web --tunnel cloudflare --tunnel-domain nscc.example.com --qr
```
It prints the public address, a one-time pairing QR code, and the token. If you named the tunnel something other than `nscc`, add `--tunnel-name <name>`.

**Step 7: Keep it running and start it at login (macOS)**
```bash
nscc web-service install --tunnel cloudflare --tunnel-domain nscc.example.com
nscc web-service status
```
If install reports `Bootstrap failed`, run the same command once more.

**Step 8: Connect your phone**
1. On the phone open `https://nscc.example.com` in Chrome (Android) or Safari (iPhone).
2. Scan the QR code from **Hubungkan HP** in the laptop app, or open the link ending in `#t=<token>`.
3. Install it: Chrome menu ⋮ → **Install app**, or Safari **Share** → **Add to Home Screen**.

**Troubleshooting**
- `1033` or `502` from Cloudflare: the tunnel is not running. Check `~/.nscc/web.log` and `nscc web-service status`.
- `cloudflared tunnel login` shows no domains: the domain is not Active in this Cloudflare account yet.
- The address does not resolve: the DNS record from step 5 is missing, or the domain is still Pending. Re-run the `route dns` command.
- The page loads but asks for a token on the laptop: expected, because tunnel traffic is treated as remote. Use `http://localhost:3457` on the laptop itself.

Optional extra layer: in the Cloudflare **Zero Trust** dashboard, add an **Access** policy (email one-time PIN) in front of the hostname so strangers cannot even reach the login screen.

## B) Cloudflare quick tunnel (no account, no domain)

```bash
nscc web --tunnel cloudflare --qr
```
Prints a random `https://<words>.trycloudflare.com` URL. It changes every time the command restarts, so an installed PWA stops working after a restart. Good for a first test; Cloudflare gives no uptime guarantee for quick tunnels.

## C) ngrok

```bash
brew install ngrok && ngrok config add-authtoken <your-token>   # token from dashboard.ngrok.com
ngrok update                                                    # old agents are rejected by ngrok
nscc web --tunnel ngrok --tunnel-domain <your-free-static-domain>.ngrok-free.dev --qr
nscc web-service install --tunnel ngrok --tunnel-domain <your-free-static-domain>.ngrok-free.dev
```
Without `--tunnel-domain` ngrok assigns a random URL. Your free static domain is listed at dashboard.ngrok.com → **Domains**. See the PWA note above.

## D) Tailscale (private VPN, nothing public)

Install Tailscale on the computer and the phone and sign in to the same account, then:
```bash
tailscale serve --bg --https=8443 3457    # use --https=443 if that port is free
nscc web --qr                             # detects the tailscale serve address automatically
```
Enable **HTTPS certificates** once in the Tailscale admin console (DNS page). Do not use Funnel unless you want the app public. The phone must have the Tailscale VPN switched on to connect. Use `--url https://<machine>.<tailnet>.ts.net:8443` if the address is not detected.

## Security when exposed to the internet

- Treat the token in `~/.nscc/web.json` like a password: whoever holds it controls your terminals and files.
- Every device gets its own revocable cookie (**Hubungkan HP** → device list). QR codes are one-time and expire in 5 minutes.
- Login attempts are rate limited (8 failures per client address or 40 overall in 10 minutes, then HTTP 429).
- The no-token "this laptop" login only works for direct `localhost` requests; anything that arrived through a proxy or tunnel (`X-Forwarded-*`, `CF-Connecting-IP`, and similar headers) must authenticate.
- File access is restricted to the folders you added as workspaces.
- Sleeping laptops drop the connection; use `caffeinate -s` or adjust Energy settings if you need it always on.
