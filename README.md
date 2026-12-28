# Skipper

A Discord music bot you can control by talking. Paste a playlist from Spotify, Apple Music, YouTube, SoundCloud or Deezer, scroll through it in Discord, and say "next song" to skip.

## Set it up

You need a computer that stays on while you use the bot, and about 5 minutes.

### 1. Create the bot in Discord

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Name it Skipper.
2. In the menu on the left, open the **Bot** page. Click **Reset Token**, then **Copy**. You can only see the token once.

Treat the token like a password. Anyone who has it controls your bot. If it leaks, reset it on the same page.

### 2. Start it

**Windows:** double-click **Skipper** in this folder. Paste your token when it asks, then click **Add to a server** and pick your server. Minimize the window while you use the bot. Closing it turns the bot off. While Skipper is on, it keeps your computer from going to sleep.

**Mac or Linux:** install the LTS version of [Node.js](https://nodejs.org) (on Linux, also run `sudo apt install ffmpeg`). Then open a terminal in this folder and run `./start-mac-linux.sh`. It asks for your token and prints an invite link.

If your copy for Windows has no `runtime` folder, install Node.js and use `tools\start-windows.bat` instead.

## Use it

Join a voice channel, then:

| Command | What it does |
|---|---|
| `/play` | Plays any song. Type its name and artist, or paste a link. No playlist needed. You can also press **Play a song** under the player. Pause while typing to pick from suggestions. It goes ahead of the rest of a playlist |
| `/playlist add` | Saves a playlist or album from a link |
| `/playlist browse` | Opens a pop-up with album covers, song names and artists. Press a number to play that song |
| `/playlist import` | Saves a playlist from a CSV or text file, with any number of songs |
| `/playlist play` | Plays a whole playlist, shuffled if you like |
| `/playlist addsong` | Adds a song to a playlist, or starts a new one |
| `/playlist sync` | Connects a saved playlist to a shared Apple Music playlist, so new songs are added by themselves |
| `/playlist refresh` | Loads the latest songs from the link right away |
| `/voteskip` | Vote once per song. A majority of people in voice skips it. Bots don’t count. The regular `/skip` still works immediately. |
| `/queue` | Shows what's next and lets you jump to a song |
| `/voice on` | Starts listening for voice commands |
| `/stats` | Privately shows how long songs take to start and how often the next one was ready |
| `/help` | Lists everything |

The player message also has buttons for all the basics.

### Playlists are private

Everyone has their own playlists. Only the person who added a playlist can see, play, change or delete it, in the window, in commands and by voice. People can use the same names without mixing them up. What's playing and what's up next is shared, because everyone in the call hears it.

Whoever runs the bot can technically open the files in the `data` folder, which hold everyone's playlists.

### The Skipper window

A real player window inside Discord. **Home** shows your playlists on top and the songs you played recently below. The menu on the left has your library, your playlists and a search for any song. It's dark, with a light mode, and Discord's pop-out button turns it into a separate window.

Search finds any song, not just the ones in your playlists. Click a result to add it up next, after songs other people asked for, or play it right away. Press the circled plus on any song to save it to one of your playlists or to a new one. Recently played is private, like your playlists.

It needs a one-time setup:

1. Install [Tailscale](https://tailscale.com/download) and sign in. It's free, and it gives your computer the permanent web address Discord requires.
2. Double-click `tools\set-up-discord-window.bat`. If it shows a link, open it and approve Funnel. The tool then copies your address.
3. In the [Discord Developer Portal](https://discord.com/developers/applications), open your Skipper app. Under **Activities > Settings**, turn on **Enable Activities**. Under **Activities > URL Mappings**, paste the address as the **Target** for `/` and save. Then, under **Activities > Settings**, turn on **Proxy Authentication** so Skipper knows whose playlists to show.
4. Turn Skipper off and on again. Join a voice channel and press **Open Skipper window** under the player message.

After it has worked once, `/playlist browse` opens the window straight away for you. Friends who use it need to be added under **App Testers** in the Developer Portal, and Discord only allows this in servers with fewer than 25 members until an app is verified. Everyone else gets the message version below.

Only Skipper's own page is shared at that address, and it only works from inside a Discord window in a server that has your bot. To turn the address off, run `tailscale funnel reset` as administrator.

### The playlist message

Without the window set up, `/playlist browse` shows a private message that only you can see. Press a song's number to play it. Use **Search** and **Go to page** to get around long playlists.

Press **⚙️ Settings** to change how it looks for you: dark mode, light mode or colors that match the albums, three layouts, a highlight color, and whether a number plays the song now, next, or adds it to the queue.

### Voice commands

Turn them on with `/voice on`. The setting is remembered. Say **Skipper** and the command. At the end of a longer sentence works too: "This song is so bad, Skipper, next song".

- "Skipper, play", "Skipper, pause", "Skipper, next song", "Skipper, go back", "Skipper, start over"
- "Skipper, volume up", "Skipper, turn this up", "Skipper, quieter", "Skipper, volume fifty", "Skipper, mute", "Skipper, unmute"
- "Skipper, shuffle", "Skipper, loop this song", "Skipper, stop looping"
- "Skipper, what song is this", "Skipper, clear the queue", "Skipper, leave"
- "Skipper, play *any song*", "Skipper, put on *any song*", "Skipper, play playlist *name*"

You can also say "Skipper" and then the command within six seconds, or "Skipper, play" and then the song within five. "Skipper, stop" pauses and keeps the queue. Anything without the name is ignored. If you'd rather not say it, run `/voice name required:False`. Songs still need it. To add your own phrases, edit the list at the top of `src/voice/intents.js`.

The first time you turn voice on, the bot downloads a more accurate speech model in the background (about 480 MB). It needs about 1 GB of memory while listening. Computers with less than 8 GB keep the lighter model, and you can force that with `SMALL_VOICE_MODEL=1` in `.env`.

**Privacy:** speech is turned into text on your computer and then dropped. Nothing is recorded. The name of a song you ask for is sent to the music services to find it. If the bot hears its name but not a command, the player message shows the words for a few seconds, except playlist names. The bot posts a message when it starts listening, and it shows as deafened when it isn't. Tell your friends anyway. Anyone can opt out with `/voice ignoreme`.

## Where the music comes from

Spotify, Apple Music and Deezer don't let bots play their songs. Skipper reads the song names from those links, then finds the same song on YouTube or SoundCloud. The title and the artist both have to match, so a song that was taken off Apple Music still plays if it's anywhere else. If it isn't, Skipper says so and skips it. It never plays something else instead.

Playing YouTube audio through a bot is against YouTube's terms. That's a risk to weigh for a private server, and a reason not to run Skipper as a public bot. To use SoundCloud only, set `AUDIO_SOURCES=soundcloud` in the `.env` file and paste SoundCloud links.

### Playlist limits

| Service | Works with | Songs |
|---|---|---|
| Spotify, no setup | Public playlists | About the first 100 |
| Spotify, connected | Public playlists and your private ones | No limit |
| Apple Music | Shared playlists | No limit with Edge or Chrome on the computer, otherwise about 300 |
| A CSV or text file | `/playlist import` | No limit |
| YouTube, SoundCloud, Deezer | Public playlists | No limit |

For Apple Music, turn on **Show on My Profile** for the playlist, then use **Share > Copy Link**. Big SoundCloud playlists can take a few minutes to load.

You can also export a playlist to a file and use `/playlist import`. The file can be a CSV with title and artist columns, iTunes' exported text file, or plain lines like `The Killers - Mr. Brightside`.

### Sync a saved playlist

Open your playlist and press **Sync**. If you imported a file, paste the shared Apple Music playlist link the first time. You can also connect or replace that link with `/playlist sync`. Skipper checks Apple Music links every five minutes while it’s running. Use **Sync** or `/playlist refresh` to check a saved link immediately, including links from other services.

The window shows when Skipper last checked, what changed and whether the service showed the full list. Only you can see this report. Sync updates the saved playlist. It leaves the current queue alone.

**Long Apple Music playlists:** Apple's page starts with 300 songs. When you press **Sync**, Skipper opens the page in a hidden Edge or Chrome and scrolls to the end, which can take a few minutes for thousands of songs. The window shows how far it is. The automatic check every five minutes only looks at the first 300, so press **Sync** after adding a song at the end.

Connecting a link with Sync only adds songs to your existing copy. A playlist originally saved from a link can also follow changes in order and removals when the service shows a complete list with a matching total. Skipper keeps hand-added songs, skips removals on incomplete or uncertain reads, and warns you if more than a quarter of the saved songs would disappear. A failed check leaves the link and songs in place.

### Connecting Spotify (optional)

Spotify requires a Premium account for this.

1. Open the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and create an app. Choose **Web API**, and set the redirect URI to `http://127.0.0.1:8888/callback`.
2. Copy the client ID and client secret into the `.env` file.
3. For your private playlists, run `npm run spotify-login` in this folder and open the link it prints.
4. Restart the bot.

Once your login is connected, anyone in your server who has the link to one of your private playlists can load it with the bot.

## If something goes wrong

- **The Skipper window is blank:** Tailscale is off. Open Tailscale, wait until it says Connected, then close the window in Discord and open it again. Skipper also starts Tailscale by itself.
- **Commands don't show up:** restart Discord. If they're still missing, invite the bot again from its window.
- **Songs start slowly:** double-click `tools\speed-test.bat`. It shows how long each step takes on your computer and saves the results in `data\speed-test.txt`. Songs normally start in a second or two.
- **Songs suddenly stop loading:** restart the bot. It updates its YouTube support at every start and once a day.
- **YouTube blocks the bot:** this mostly happens on rented servers, so try running it at home. You can also point `YTDLP_COOKIES` in `.env` to an exported cookies.txt file, ideally from a spare account.
- **Voice commands are missed:** look at the player message. If it shows what you said, it heard you but didn't understand, so try the example next to it. If it shows nothing, check that Discord isn't cutting off your voice (User Settings > Voice & Video > Input Sensitivity), and leave a short gap around the command.
- **Wrong token:** click **Change token** in the Skipper window. On Mac or Linux, run `npm run setup`.

The bot's window shows the details of any error. In the Skipper app, click **Show details**.

Speech recognition uses [Parakeet TDT 0.6B v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2) by NVIDIA (CC BY 4.0) and [Moonshine](https://github.com/moonshine-ai/moonshine) (MIT), through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).
