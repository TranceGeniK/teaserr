<p align="center"><img src="public/icon.png" width="96" alt=""></p>

# Reelseerr

A TikTok-style trailer feed for [Seerr](https://github.com/seerr-team/seerr). Trailers play one after another; **Add** requests the title in Seerr, **Skip** makes sure you never see it again.

- **Sections:** *For you* mixes everything; *Recommended* ("because you requested…", from your Seerr request history), *Trending*, *Coming soon* and *Popular* each have their own feed.
- **Watchable trailers only:** uploads below 720p are ignored (`MIN_QUALITY`), and titles with no decent trailer are left out.
- **Only things you don't have:** titles already available, requested or being processed are left out.
- **Your language:** titles, descriptions and trailers in the language you set, falling back to English trailers when there's none.
- **Desktop and phone:** keyboard shortcuts on desktop, swipes and big buttons on a phone. Served over HTTPS, it can be installed as a home-screen app.
- **Where to stream:** logos of the subscription and free services carrying each title in your country (JustWatch data via TMDB), linked to the full list.
- **Ratings at a glance:** TMDB, IMDb and Rotten Tomatoes (Tomatometer and Popcornmeter) scores under each title, from Seerr; each badge links to its page.
- **Pick the quality profile per title:** Add uses your Radarr/Sonarr default, or any other profile you choose for that one trailer.
- **Set up in the browser:** a first-run wizard finds Seerr and connects with a Plex, Jellyfin/Emby or Seerr sign-in, or an API key. Everything else lives on a Settings page, and a short intro explains the controls the first time.
- **Undo:** for 10 minutes after a misclick on Add, Undo removes the request from Seerr *and* the title from Radarr/Sonarr.
- **Tiny:** one Node.js process, no dependencies, no database: decisions live in a JSON file.

## Quick start

```yaml
services:
  reelseerr:
    image: ghcr.io/trancegenik/reelseerr:latest
    container_name: reelseerr
    restart: unless-stopped
    ports:
      - "8484:8484"
    volumes:
      - ./config:/config
```

Open `http://<host>:8484`. The setup page looks for Seerr on the same machine and on the Docker network (port 5055, container names `seerr`, `jellyseerr`, `overseerr`). Then connect it in one of these ways:

- **Sign in with Plex**, **Jellyfin/Emby** or a **Seerr account**, whichever your Seerr offers. Use an admin account: Reelseerr reads Seerr's API key once, stores it, and signs out. It never keeps your password or Plex token.
- **Use an API key** (Seerr → Settings → General), e.g. if you aren't the Seerr admin and yours gave you a key.

After that, pick a section and press **Start watching**. That click matters, because browsers only let videos play with sound after you've interacted with the page.

### Unraid

Until it's in Community Applications, add the template by hand from the Unraid terminal:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-reelseerr.xml \
  https://raw.githubusercontent.com/TranceGeniK/reelseerr/main/unraid/reelseerr.xml
```

Then Docker tab → **Add Container** → pick **reelseerr** under *Template*.

## Configuration

Everything can be set from the **Settings** page; it's saved in `/config/settings.json`. Environment variables are optional. When one is set, it wins and the matching setting is locked in the UI, which is handy for declarative setups:

| Variable | Default | |
|---|---|---|
| `SEERR_URL` | | How the container reaches Seerr, e.g. `http://192.168.1.10:5055`. |
| `SEERR_API_KEY` | | Seerr → Settings → General → API Key. |
| `LANGUAGE` | `en` | Metadata and trailer language (`fr`, `de`, `es`, …). |
| `SEERR_PUBLIC_URL` | `SEERR_URL` | Seerr address as seen from your browser, for the "Open in Seerr" links. |
| `SEERR_USER_ID` | API key owner | Attribute requests to this Seerr user and base recommendations on their requests. |
| `DEFAULT_SECTION` | `trending` | Section the landing page starts on: `trending`, `foryou`, `recommended`, `upcoming`, `popular`. |
| `MEDIA_TYPES` | `movie,tv` | `movie`, `tv` or both. |
| `LATER_DAYS` | `14` | How long **Later** keeps a title out of the feed. |
| `STREAMING_REGION` | Seerr's | Country (2 letters, e.g. `FR`) for the "where to stream" logos. |
| `MIN_QUALITY` | `720` | Lowest trailer resolution (as reported by TMDB) worth showing; `0` keeps everything. |
| `PORT` | `8484` | |
| `PUID` / `PGID` | `1000` / `1000` | User the app runs as; owner of `/config`. Use `99`/`100` on Unraid. |

TV shows are requested with all seasons. The profile picker lists the profiles of your default (non-4K) Radarr and Sonarr servers. Choosing a non-default one needs an API key with Seerr's *Advanced requests* permission, which admin keys have. Requests follow Seerr's usual rules: with an admin API key they're auto-approved and sent to Radarr/Sonarr right away.

## Controls

| Desktop | Phone | |
|---|---|---|
| `↑` / `A` | swipe right on the details, or **Add** | Request it in Seerr |
| `→` / `J` | swipe left on the details, or **Skip** | Never show it again |
| `↓` / `L` | **Later** | Hide it for `LATER_DAYS` |
| `←` / `Z` | **Undo** in the toast | Undo the last choice |
| `Space` / `K` | tap the video | Pause / play |
| `M` | 🔊 | Mute |
| `P` | Profile menu | Quality profile for this title |
| `1`–`5` | tabs at the top | Switch section |

A trailer that plays to the end without a choice moves on to the next one and may come back another day. If a trailer can't be embedded, the next available video for that title is tried, then the title is dropped for 30 days.

## Security

Reelseerr has **no login of its own**: anyone who can open the page can request titles with your API key's permissions and change its settings. Keep it on your LAN, or put it behind an authenticating reverse proxy (Authelia, Authentik, basic auth, Tailscale…). The API key stays on the server and is never sent to the browser. Sign-in passwords and Plex tokens pass through the Reelseerr server once, on their way to Seerr, and aren't stored; over plain HTTP they cross your network unencrypted, like Seerr's own login page would. Changing the Seerr URL requires typing the key again, so the saved key can't be redirected to another server.

## How it works

The server asks Seerr for discover lists and recommendations, drops what you already have or have decided on, then fetches each candidate's details to find a YouTube trailer. Ready-to-play items go to the page in small batches. The page plays them with the official YouTube IFrame Player API, with nothing drawn over the player.

Only Seerr 3.x has been tested. Overseerr and Jellyseerr share the same API and will probably work, but they're untested.

## Credits

- Metadata and trailers come from [TMDB](https://www.themoviedb.org) through Seerr. *This product uses the TMDB API but is not endorsed or certified by TMDB.*
- Trailers are played by YouTube's embedded player.
- Reelseerr is an independent project, not affiliated with Seerr, Overseerr or Jellyseerr.
- Built with AI assistance (Claude Code).

## License

MIT
