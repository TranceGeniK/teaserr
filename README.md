<p align="center"><img src="public/icon.png" width="96" alt=""></p>

# Teaserr

A TikTok-style trailer feed for [Seerr](https://github.com/seerr-team/seerr). Trailers play one after another; **Add** requests the title in Seerr, **Skip** makes sure you never see it again.

<p align="center"><img src="docs/screenshots/feed.jpg" alt="The trailer feed on desktop: the trailer on the left; title, ratings, description, cast and the Skip / Later / Add buttons on the right"></p>

<table>
  <tr>
    <td width="24%"><img src="docs/screenshots/phone.jpg" alt="The feed on a phone"></td>
    <td><img src="docs/screenshots/home.jpg" alt="The home page with its sections"><br><br><img src="docs/screenshots/lists.jpg" alt="Building a custom list with the filters of Seerr's Discover page and a live preview"></td>
  </tr>
</table>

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
  teaserr:
    image: ghcr.io/trancegenik/teaserr:latest
    container_name: teaserr
    restart: unless-stopped
    ports:
      - "8484:8484"
    volumes:
      - ./config:/config
```

Open `http://<host>:8484`. It first asks for the setup code that Teaserr prints in its log at start (`docker logs teaserr`, or the container's log on Unraid): until it's connected, that code is what keeps someone else on your network from setting it up first. The setup page then looks for Seerr on the same machine and on the Docker network (port 5055, container names `seerr`, `jellyseerr`, `overseerr`). Then connect it in one of these ways:

- **Sign in with Plex**, **Jellyfin/Emby** or a **Seerr account**, whichever your Seerr offers. Use an admin account: Teaserr reads Seerr's API key, stores it, and keeps that Seerr session as your sign-in. It never keeps your password or Plex token.
- **Use an API key** (Seerr → Settings → General), e.g. if you aren't the Seerr admin and yours gave you a key.

After that, pick a section and press **Start watching**. That click matters, because browsers only let videos play with sound after you've interacted with the page.

### Unraid

Until it's in Community Applications, add the template by hand from the Unraid terminal:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-teaserr.xml \
  https://raw.githubusercontent.com/TranceGeniK/teaserr/main/unraid/teaserr.xml
```

Then Docker tab → **Add Container** → pick **teaserr** under *Template*.

## Configuration

Everything can be set from the **Settings** page; it's saved in `/config/settings.json`. Environment variables are optional. When one is set, it wins and the matching setting is locked in the UI, which is handy for declarative setups:

| Variable | Default | |
|---|---|---|
| `SEERR_URL` | | How the container reaches Seerr, e.g. `http://192.168.1.10:5055`. |
| `SEERR_API_KEY` | | Seerr → Settings → General → API Key. |
| `LANGUAGE` | `en` | Metadata and trailer language (`fr`, `de`, `es`, …). |
| `SEERR_PUBLIC_URL` | `SEERR_URL` | Seerr address as seen from your browser, for the "Open in Seerr" links. |
| `SEERR_USER_ID` | API key owner | Who an admin signed in with the API key is: their requests and history. |
| `DEFAULT_SECTION` | `trending` | Section the landing page starts on: `trending`, `foryou`, `recommended`, `upcoming`, `popular`. |
| `MEDIA_TYPES` | `movie,tv` | `movie`, `tv` or both. |
| `LATER_DAYS` | `14` | How long **Later** keeps a title out of the feed. |
| `STREAMING_REGION` | Seerr's | Country (2 letters, e.g. `FR`) for the "where to stream" logos. |
| `MIN_QUALITY` | `720` | Lowest trailer resolution (as reported by TMDB) worth showing; `0` keeps everything. |
| `PORT` | `8484` | |
| `PUID` / `PGID` | `1000` / `1000` | User the app runs as; owner of `/config`. Use `99`/`100` on Unraid. |

TV shows are requested with all seasons. The profile picker lists the profiles of your default (non-4K) Radarr and Sonarr servers. It shows for people with Seerr's *Advanced requests*, *Manage requests* or *Admin* permission, as on Seerr's own page (Seerr's API itself doesn't check it, so Teaserr does).

## People

Everyone signs in with their own Seerr account (Plex, Jellyfin/Emby or a local Seerr account, whichever your Seerr allows), once per device. Each person has their own history: what one skips or saves for later still shows for the others. **Add** requests the title as that person, with their Seerr session, so Seerr's usual rules apply: their right to request, their quotas, and auto-approval only if they have it. Recommendations follow each person's own requests. Custom lists are everyone's sections: Seerr admins build and edit them, everyone watches them.

Only Seerr admins can change the settings. An admin can also sign in with the API key (on the sign-in page, under *Admin*), for instance to fix the connection when no Seerr account can sign in; they're then the key's owner (or `SEERR_USER_ID`).

Seerr ends its sessions after a while (30 days by default): Teaserr then asks that person to sign in again at their next **Add**. Undo of an **Add** within 10 minutes uses the API key, so it also works once Seerr has approved the request. Changing the Seerr URL signs everyone out and puts the history aside with that address (a Seerr's user ids mean other people on another one); switching back to it brings that history back. Changing the API key signs out the API-key sign-ins.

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

Once connected, nothing but the sign-in page works without signing in, and only Seerr admins can change settings. Until then (first run), setup needs the code the server prints in its log at each start, so whoever reaches it first can't point it at a Seerr of their own and collect your household's sign-ins. The API key stays on the server and is never sent to the browser. Passwords and Plex tokens pass through the Teaserr server on their way to Seerr and aren't stored; over plain HTTP they cross your network unencrypted, like Seerr's own login page would, so use HTTPS (a reverse proxy) beyond your LAN. Each sign-in keeps that person's Seerr session cookie in `/config/sessions.json` (readable by the app's user only), to make their requests; the browser only gets a random Teaserr cookie, stored hashed. Changing the Seerr URL requires typing the key again, so the saved key can't be redirected to another server.

## How it works

The server asks Seerr for discover lists and recommendations, drops what you already have or have decided on, then fetches each candidate's details to find a YouTube trailer. Ready-to-play items go to the page in small batches. The page plays them with the official YouTube IFrame Player API, with nothing drawn over the player.

Only Seerr 3.x has been tested. Jellyseerr shares its API and will probably work, but it's untested. Overseerr is not supported: it numbers media statuses differently (its 6 is "deleted", Seerr's is "blocklisted"), so titles deleted there would never come back. Overseerr is archived; Seerr is its successor.

## Credits

- Metadata and trailers come from [TMDB](https://www.themoviedb.org) through Seerr. *This product uses the TMDB API but is not endorsed or certified by TMDB.*
- Trailers are played by YouTube's embedded player.
- Teaserr is an independent project, not affiliated with Seerr, Overseerr or Jellyseerr.
- Built with AI assistance (Claude Code).

## License

MIT
