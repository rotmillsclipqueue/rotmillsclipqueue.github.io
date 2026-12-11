# RotmillsClipQueue

A free Windows app for creators who post the same short videos to TikTok and YouTube.
Drop in your clips, give them titles, descriptions and tags (one by one or in bulk with
templates), put them in order, pick a schedule, and RotmillsClipQueue uploads them for you.

Website: https://rotmillsclipqueue.github.io/

![RotmillsClipQueue](docs/screenshot.png)

## Features

- A queue of videos: add files or whole folders, drag to reorder, rename by pattern
  (`Devlog #{n} - {title}`)
- One description and tag set for many videos at once, templates for repeating setups
- TikTok: post to your profile or send to TikTok drafts; privacy, comments, Duet, Stitch,
  commercial content disclosure, AI-generated label and cover frame, all chosen by you
- YouTube: public, unlisted or private, scheduled publishing, category, playlist,
  made-for-kids flag, custom thumbnail from any frame
- Scheduling: equal intervals (every 12 hours, every day, every other day, every week)
  or fixed times every day
- English and Russian interface

## How it works

RotmillsClipQueue runs a small local server on `127.0.0.1:7531` and opens its interface in your
browser. It talks only to the official TikTok Content Posting API and YouTube Data API,
after you sign in and approve access. There is no RotmillsClipQueue account: your
videos, settings and sign-in tokens stay on your computer
(`%LOCALAPPDATA%\ClipQueue`).

The only server is a small TikTok sign-in relay (`relay/`). TikTok needs the app's secret
key to issue tokens, and that key must not ship inside an open-source app, so the relay
adds it to sign-in and renewal requests and passes TikTok's answer back. It stores nothing.

TikTok's API has no scheduled publishing, so RotmillsClipQueue posts TikTok videos at their time
itself. If RotmillsClipQueue was closed at that moment, the post goes out the next time it
starts. YouTube scheduling is done by YouTube, so those videos go live even when your
computer is off.

## Security

- The local server listens on `127.0.0.1` only, so other computers can't reach it.
- It answers only requests addressed to `127.0.0.1` or `localhost` (no DNS rebinding),
  and accepts commands only from its own page (a custom header other websites can't
  send without a CORS preflight, which it never allows).
- Sign-in tokens are stored in `%LOCALAPPDATA%\ClipQueue\accounts.json` and are sent only
  to TikTok (sign-in and renewal through the relay) and Google. Disconnecting an account
  revokes its token.

## Download

Get `ClipQueue.exe` from [Releases](https://github.com/rotmillsclipqueue/rotmillsclipqueue.github.io/releases/latest)
and run it. Windows SmartScreen may warn about an unknown publisher: choose
"More info", then "Run anyway".

## Run from source

Python 3.10+ is enough, no packages needed. `ffmpeg` on PATH is optional (better preview
frames).

```
python ClipQueue.pyw
```

Without built-in keys you need your own API keys (Settings, "Your own API keys"):
a Google Cloud project with YouTube Data API v3 and a Desktop OAuth client, and a TikTok
developer app with Login Kit (Desktop, redirect URI `http://127.0.0.1:7531/oauth/tiktok/`)
and Content Posting API.

## Build the exe

```
powershell -ExecutionPolicy Bypass -File build.ps1
```

An optional `keys.json` next to `build.ps1` is bundled as the built-in API keys:

```json
{"tiktok_client_key": "", "tiktok_client_secret": "", "tiktok_relay_url": "", "google_client_id": "", "google_client_secret": ""}
```

The TikTok client secret is never bundled: the exe signs in through `tiktok_relay_url`.

## TikTok sign-in relay

`relay/` is a Cloudflare Worker (free plan is enough). Deploy it and set its secrets:

```
cd relay
npx wrangler deploy
npx wrangler secret put TIKTOK_CLIENT_KEY
npx wrangler secret put TIKTOK_CLIENT_SECRET
```

Then put its address into `keys.json` as `tiktok_relay_url`.

## Legal

- [Terms of Service](https://rotmillsclipqueue.github.io/terms-of-service)
- [Privacy Policy](https://rotmillsclipqueue.github.io/privacy-policy)

RotmillsClipQueue is an independent project, not affiliated with TikTok, ByteDance, YouTube or
Google. MIT License.
