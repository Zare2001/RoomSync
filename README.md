# RoomSync

Play your Spotify on several MacBooks in one room, in time with each other. One MacBook (the host) runs RoomSync and Spotify; the others only open a web page.

## Start

1. Install [Node.js](https://nodejs.org) (LTS, version 18 or newer) on one MacBook.
2. Double-click `start.command`. If macOS blocks it, open Terminal, type `bash ` (with the space), drag the file into the window and press Return.
3. If macOS asks about incoming connections or the local network, choose **Allow**.
4. The page opens by itself. Keep the Terminal window open.

## Connect the other MacBooks

1. Join the same Wi-Fi. Guest networks often stop devices from seeing each other, so use the normal one or a phone hotspot.
2. Press **Add device** at the top right: scan the QR code with a phone, or type the address on another laptop. Chrome is recommended.
3. The browser warns about the certificate, because your own laptop made it. Check that the address is the one from the Terminal window, then click **Advanced** and **Proceed**.
4. If macOS asks whether Chrome may find devices on the local network, choose **Allow**.
5. Join on the page, so the browser may play sound.

## Play Spotify

The host needs macOS 14.4 or newer, the Spotify app, and Apple's command line tools (`xcode-select --install`).

1. Press **Play my Spotify here** on any laptop. The first time, a small helper is built, which can take a minute.
2. On the host, macOS asks whether **RoomSync Tap** may record system audio. Choose **Allow**. It listens to Spotify only, and nothing is saved.
3. macOS may also ask whether your Terminal may control **Spotify**. Allow it for song titles and for play, pause, skip and seek from every laptop.
4. Play something in Spotify. Set Spotify's own volume to maximum and use each laptop's volume keys.

While RoomSync is on, Spotify's own output is muted on the host, so you hear only the synced sound. Everything runs a little behind Spotify (the **Buffer**, 0.7 s to begin with). If Wi-Fi is poor the buffer grows by itself.

**No sound?** Open System Settings > Privacy & Security > Screen & System Audio Recording, and turn on **RoomSync Tap** under "System Audio Recording Only". Then stop and start again. Details are in `data/tap.log` and `data/tap-build.log`.

**Without the helper**: open "Use Spotify in a Chrome tab", start open.spotify.com, and share that tab with its audio.

This is for your own listening at home. Spotify's terms may not allow playing one stream on several devices.

## 8D sound

In **Party**, switch on **8D sound**: the music travels around the listening spot from laptop to laptop. Place the laptops on the map as they really stand.

## Movie mode

Needs ffmpeg on the host: `brew install ffmpeg`.

1. Press **Movie** at the top left. Drag two laptops to the left and right of the monitor on the map, and one behind you.
2. Turn the arrow on the listening spot towards the screen, or press **Turn me towards the screen**. Each laptop now shows its part: Front left, Front right, Back.
3. Press **Test speakers** to hear them one by one.
4. **Add movie**, or put files in the `movies` folder. Choose one.
5. On the laptop with the monitor, press **Open movie window**, drag it to the monitor and double-click it.
6. Press play. **Lip sync** and **Sound from behind** are sliders on the left.

A 5.1 or 7.1 file plays its real surround channels. From a stereo file, the sound for behind is worked out from the ambience in the recording. From a Dolby Atmos file you hear the 5.1 or 7.1 part; the separate Atmos objects and height are not decoded.

**Websites** (YouTube and similar): use "Website in a Chrome tab". The picture is shown a little later so that it matches the sound. Services with copy protection, such as Netflix, show a black picture.

## Your own files

Add files on the page, or copy them into the `music` folder. Supported: mp3, m4a, aac, wav, flac, ogg, opus, aiff (up to 500 MB each). Browsers cannot decode every format, such as aiff in Chrome; mp3, m4a and wav are the safe choices. Copy-protected files do not play.

Anyone on your network who opens the address can control the music and add files.

## Place the laptops on the map

Drag each laptop to where it stands in the room, and drag the listening point to where you are.

- **One spot**: the sound from all laptops arrives together at the listening point.
- **Whole room**: the best compromise for the whole room.
- **Off**: no distance correction.

Sound needs about 3 ms per metre, so it cannot line up exactly everywhere at once. Away from the best place a few milliseconds of difference remain, which is normally not heard as an echo.

## Tune the room

Each laptop chirps a few times and listens to the others. RoomSync then knows the real delay, loudness and place of every device. It times the direct sound, not the reflections from the walls.

1. Press **Tune the room** on the right and allow the microphone on every laptop. Use the built-in speakers at about 60% volume.
2. Keep the page in front on every laptop, keep the room quiet and start.
3. If the map comes out turned or mirrored, use the buttons under it. Sound tells distances, not directions.

Play `Click test` to check: at the listening point you should hear one click, not two.

## A phone on the listening spot

1. On the phone, on the same Wi-Fi, open the same address and switch on **This device only listens**, then join. It plays no music.
2. Put it where your head will be. Allow its microphone.
3. For the place on the map as well: allow the microphone on at least three laptops (**Tune the room**). This takes three laptops.
4. Press **Tune the room to this spot**. The laptops chirp; then RoomSync checks the result and shows how far apart they arrive. Moved the phone? Tune again.

Keep the phone's screen on while it measures. Any laptop can do this too: **Use as listening spot** in the list.

## Different volumes

Each measurement also hears how loud every laptop is, whatever its volume setting, and turns the louder ones down to the quietest. Changed a laptop's volume keys? Measure again. If one is much quieter, turn that one up first. **Match loudness** switches this off.

## Light and dark

The button at the top right switches between Auto (follows the Mac), Light and Dark. Each device keeps its own choice.

## Troubleshooting

- **The page does not open on another MacBook**: check that both use the same Wi-Fi, turn off VPNs, and check System Settings > Network > Firewall and Privacy & Security > Local Network.
- **The address stopped working**: it can change with the network. Look at the Terminal window or restart.
- **"Port already in use"**: RoomSync is already running in another window. Close that one.
- **Echo or a late laptop**: use built-in speakers, not Bluetooth or AirPlay, and tune the room again.
- **Music stops on a laptop**: keep it plugged in with the lid open and the page visible.
- **No microphone**: click the icon left of the address and allow it, then reload. Also check System Settings > Privacy & Security > Microphone.

The layout is saved in `data`. Delete that folder to start fresh. Settings for Terminal: `PORT`, `HTTP_PORT`, `MUSIC_DIR`, `DATA_DIR`, `NO_OPEN=1`.
