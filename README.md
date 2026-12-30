# RoomSync

Play your Spotify on several MacBooks in one room, in time with each other. One MacBook (the host) runs RoomSync and Spotify; the others only open a web page.

## Start

**As an app.** Double-click **mac/Install on Mac.command** once. RoomSync is then in your Applications, with everything it needs inside. Open it and the page opens; its icon in the Dock and the menu bar has the address for other devices, Restart, Open at Login and Quit.

- The first time, macOS asks whether RoomSync may open its folder, find devices in your network, and later control Spotify. Allow all three.
- The app starts the RoomSync that is in this folder, so leave the folder where it is. Your music and settings are in it.
- You need macOS 13 or newer and Apple's command line tools (`xcode-select --install`). The log is `data/mac-app.log`.

**Without the app.** Double-click **start.command**. It needs [Node.js](https://nodejs.org) 18 or newer. Keep its window open.

Only the Mac that hosts needs any of this.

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

One button, one round of about 10 to 25 seconds, always the same: with or without Bluetooth speakers, with or without a phone on the listening spot. Every device that plays chirps three times. The laptops listen, and so does the phone on the listening spot. RoomSync then knows the real delay, loudness and place of every device. It times the direct sound, not the reflections from the walls.

1. Set every device to about 60% volume. On the map, put them roughly where they stand.
2. Press **Tune the room**, then **Start**, and keep the room quiet. Keep the page in front on every device.
3. A device that nobody heard is named. Turn it up and tune again. The others are in sync.
4. If the map comes out turned or mirrored, use the buttons under it. Sound tells distances, not directions.

One laptop with a microphone is enough. It asks for that when it joins; choose **Allow on every visit**, then it asks only once. With three or more, the places on the map are measured as well. Phones that play do not listen: an iPhone changes its own sound while its microphone is open.

Reloaded a page, or connected a speaker again? Its delay can be different then, so tune again.

Play `Click test` to check: at the listening point you should hear one click, not two.

## iPhone app

Double-click **iphone/Install on iPhone.command** with the iPhone connected by cable. The app finds this room by itself, without an address or a certificate warning. See `iphone/README.md`.

Every device has one job, and you can change it at any time at the top of the page:

- **Speaker**: plays the music.
- **Listening spot**: silent, tunes the room to where it lies.
- **Remote control**: only controls. It makes no sound and is not on the map.

An iPhone that plays needs its own tuning. If it plays through a Bluetooth speaker or a TV, see [Bluetooth speakers and TVs](#bluetooth-speakers-and-tvs).

### The iPhone as host

In the app, tap **Host on this iPhone**. No Mac has to run RoomSync then: laptops open the address that the iPhone shows (tap **+**, then **Send the address**), and other iPhones find the room in their app.

- Music: Spotify or another music app on the iPhone (**Play music from this iPhone**), files from the iPhone, or Spotify in a Chrome tab that a laptop shares.
- Not on an iPhone host: movie files.
- Use normal Wi-Fi, and keep the app open. It tries to go on while the iPhone is locked, but iOS decides.

The app contains the same server as the Mac (`phone-host.js` starts it, in Node.js for iOS). The app sends it `start`, `stop` and `wake` as lines of JSON through a pipe.

## A phone on the listening spot

1. On the phone, on the same Wi-Fi, open the RoomSync app (or the same address in Safari), choose **Listening spot**, then join. It plays no music.
2. Put it where your head will be. Allow its microphone.
3. Press **Tune the room to this spot**. This is the same single round, and what the phone hears counts most. Moved the phone? Tune again.

Keep the phone's screen on while it measures. Any laptop can do this too: **Use as listening spot** in the list.

## Best places for the devices

1. Put a phone that plays nothing where you sit, and set it to **Listening spot**.
2. Under the map, press **Best places**. Drag the phone on the map to where it lies and turn its arrow to where you look. Check **Room size**.
3. Each device gets a ring on the map: all around you for music, or the places of a cinema in **Movie**. They stand equally far from you where the room allows it, and away from the walls. Put them there.
4. Press **They are in place: tune now**. The phone measures all of them and lines them up.

## Bluetooth speakers and TVs

A Bluetooth speaker is often 0.1 to 0.3 seconds late, and a TV over AirPlay about 2 seconds. RoomSync measures that and lets everything else wait for it.

1. On the device that sends the sound, tap **This phone is** at the top and turn on **Bluetooth speaker or TV**. Or turn it on in the device list.
2. On the map, put that device where its speaker stands.
3. Tune the room as always. Somebody else has to listen: a laptop that plays through its own speakers, or a phone on the listening spot.

- A speaker that was switched off and on again can have another delay. Tune again.
- One speaker by hand: on a MacBook that plays, open **Tune the room**, hold the MacBook about 10 cm from the speaker and press **Measure** next to its name. Only that speaker changes.
- A TV that is more than a second late is not heard the first time. Tune once more: RoomSync then waits longer for it.
- Some speakers change their delay while they play. RoomSync cannot follow that.

## Different volumes

Each measurement also hears how loud every laptop is, whatever its volume setting, and turns the louder ones down, by 9 dB at most. Changed a laptop's volume keys? Measure again. If one is much quieter, turn that one up first. **Match loudness** switches this off.

## Light and dark

The button at the top right switches between Auto (follows the Mac), Light and Dark. Each device keeps its own choice.

## Troubleshooting

- **The page does not open on another MacBook**: check that both use the same Wi-Fi, turn off VPNs, and check System Settings > Network > Firewall and Privacy & Security > Local Network.
- **The address stopped working**: it can change with the network. Look at the Terminal window or restart.
- **"Port already in use"**: RoomSync is already running in another window. Close that one.
- **Echo or a late laptop**: tune the room again. For a Bluetooth speaker or a TV, see [Bluetooth speakers and TVs](#bluetooth-speakers-and-tvs).
- **Music stops on a laptop**: keep it plugged in with the lid open and the page visible.
- **No microphone**: click the icon left of the address and allow it, then reload. Also check System Settings > Privacy & Security > Microphone.

The layout is saved in `data`. Delete that folder to start fresh. Settings for Terminal: `PORT`, `HTTP_PORT`, `MUSIC_DIR`, `DATA_DIR`, `NO_OPEN=1`.
