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
| `/play` | Plays a song by name, or any link. It goes ahead of the rest of a playlist |
| `/playlist add` | Saves a playlist or album from a link |
| `/playlist browse` | Opens a pop-up with album covers, song names and artists. Press a number to play that song |
| `/playlist import` | Saves a playlist from a CSV or text file, with any number of songs |
| `/playlist play` | Plays a whole playlist, shuffled if you like |
| `/playlist addsong` | Adds a song to a playlist, or starts a new one |
| `/playlist refresh` | Loads the latest songs from the original link |
| `/voteskip` | Vote once per song. A majority of people in voice skips it. Bots don’t count. The regular `/skip` still works immediately. |
| `/queue` | Shows what's next and lets you jump to a song |
| `/voice on` | Starts listening for voice commands |
| `/stats` | Privately shows startup times and how often the next song was ready. Timing starts after search and ends when the local player starts playing. |
| `/help` | Lists everything |

The player message also has buttons for all the basics.

### Playlists are private

Everyone has their own playlists. Only the person who added a playlist can see, play, change or delete it, in the window, in commands and by voice. People can use the same names without mixing them up. What's playing and what's up next is shared, because everyone in the call hears it.

Whoever runs the bot can technically open the files in the `data` folder, which hold everyone's playlists.

### The Skipper window

A real player window inside Discord: a scrolling song list with album covers, search, play, pause, skip, shuffle, repeat and volume. It's white, with a grey dark mode. Discord's pop-out button turns it into a separate window.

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

Turn them on with `/voice on`. The setting is remembered. Say **Skipper** first, then the command:

- "Skipper, play", "Skipper, pause", "Skipper, next song", "Skipper, go back", "Skipper, start over"
- "Skipper, volume up", "Skipper, volume fifty", "Skipper, mute", "Skipper, unmute"
- "Skipper, shuffle", "Skipper, loop this song", "Skipper, stop looping"
- "Skipper, what song is this", "Skipper, clear the queue", "Skipper, leave"
- "Skipper, play *any song*", "Skipper, play playlist *name*"

You can also say "Skipper", wait a moment, and then say the command. Anything without the name is ignored. If you'd rather not say it, run `/voice name required:False`. To add your own phrases, edit the list at the top of `src/voice/intents.js`.

The first time you turn voice on, the bot downloads a more accurate speech model in the background (about 480 MB). It needs about 1 GB of memory while listening. Computers with less than 8 GB keep the lighter model, and you can force that with `SMALL_VOICE_MODEL=1` in `.env`.

**Privacy:** speech is turned into text on your computer and then dropped. Nothing is recorded or sent anywhere. The bot posts a message when it starts listening, and it shows as deafened when it isn't. Tell your friends anyway. Anyone can opt out with `/voice ignoreme`.

## Where the music comes from

Spotify, Apple Music and Deezer don't let bots play their songs. Skipper reads the song names from those links, then plays the best match it finds on YouTube or SoundCloud. Now and then it picks a different version.

Playing YouTube audio through a bot is against YouTube's terms. That's a risk to weigh for a private server, and a reason not to run Skipper as a public bot. To use SoundCloud only, set `AUDIO_SOURCES=soundcloud` in the `.env` file and paste SoundCloud links.

### Playlist limits

| Service | Works with | Songs |
|---|---|---|
| Spotify, no setup | Public playlists | About the first 100 |
| Spotify, connected | Public playlists and your private ones | No limit |
| Apple Music | Shared playlists | As many as Apple's page lists, about 300 |
| A CSV or text file | `/playlist import` | No limit |
| YouTube, SoundCloud, Deezer | Public playlists | No limit |

For Apple Music, turn on **Show on My Profile** for the playlist, then use **Share > Copy Link**. Big SoundCloud playlists can take a few minutes to load.

To load a longer Apple Music or Spotify playlist, export it to a file and use `/playlist import`. The file can be a CSV with title and artist columns, iTunes' exported text file, or plain lines like `The Killers - Mr. Brightside`.

### Connecting Spotify (optional)

Spotify requires a Premium account for this.

1. Open the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and create an app. Choose **Web API**, and set the redirect URI to `http://127.0.0.1:8888/callback`.
2. Copy the client ID and client secret into the `.env` file.
3. For your private playlists, run `npm run spotify-login` in this folder and open the link it prints.
4. Restart the bot.

Once your login is connected, anyone in your server who has the link to one of your private playlists can load it with the bot.

## If something goes wrong

- **Commands don't show up:** restart Discord. If they're still missing, invite the bot again from its window.
- **Songs suddenly stop loading:** restart the bot. It updates its YouTube support at every start and once a day.
- **YouTube blocks the bot:** this mostly happens on rented servers, so try running it at home. You can also point `YTDLP_COOKIES` in `.env` to an exported cookies.txt file, ideally from a spare account.
- **Voice commands are missed:** look at the player message. If it shows what you said, it heard you but didn't understand. If it shows nothing, check that Discord isn't cutting off your voice (User Settings > Voice & Video > Input Sensitivity), and leave a short gap around the command.
- **Wrong token:** click **Change token** in the Skipper window. On Mac or Linux, run `npm run setup`.

The bot's window shows the details of any error. In the Skipper app, click **Show details**.

Speech recognition uses [Parakeet TDT 0.6B v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2) by NVIDIA (CC BY 4.0) and [Moonshine](https://github.com/moonshine-ai/moonshine) (MIT), through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).
