# RoomSync on your iPhone

The app shows the same RoomSync page as a laptop, finds your Mac by itself and keeps the screen awake. It can also be the host itself, without a Mac.

## Install

You need a Mac with Xcode (free, from the App Store), an iPhone with iOS 16.4 or newer, a cable, and an Apple ID. A free Apple ID is enough.

1. Connect the iPhone with the cable and unlock it.
2. Double-click **Install on iPhone.command** and follow the steps in the window.

The first time you do three things yourself. The window tells you when and where:

- sign in with your Apple ID in Xcode (Settings > Accounts)
- turn on Developer Mode on the iPhone (Settings > Privacy & Security)
- trust yourself on the iPhone (Settings > General > VPN & Device Management)

The first time the installer also downloads 51 MB from GitHub: the engine that lets the iPhone be the host. It uses that file only if it is exactly the known one, and keeps it for the next time.

The installer never asks for a password. If macOS or Xcode asks for one, it does so in its own window.

macOS does not want to open the file? Open Terminal, type `bash`, a space, drag the file into the window and press Return.

## Use

Start RoomSync on the Mac (the RoomSync app or `start.command`), open the app on the iPhone, and tap **Allow** when it asks about devices in your local network. Both must be in the same Wi-Fi, or one on the hotspot of the other. All rooms nearby are in the list; to go to another one later, tap **+** and then **Change room**.

## Play from Spotify or another music app on the iPhone

This works in every room, with a Mac or an iPhone as host.

1. In the app tap **Play music from this iPhone**.
2. Apple asks what to share. Tap **Start Broadcast**. On iOS 27 and newer, choose the whole screen.
3. Open Spotify or another music app and press play.
4. Turn the volume of this iPhone all the way down. The other devices play the music, and this iPhone becomes a remote control.

Apple shows a red recording sign as long as it runs. That is normal: iOS gives the sound of other apps only together with the screen. RoomSync throws the picture away and records nothing. Tap the red sign to stop. An app may refuse to share its sound; then the room stays silent.

## The iPhone as host

No Mac at hand? Tap **Host on this iPhone** in the app.

- **Who can join:** other iPhones with the app find the room by themselves. Laptops open the address that the iPhone shows (`https://...:8443`) in Chrome. A laptop warns about the certificate the first time: choose Advanced, then Proceed.
- **Music:** a music app on an iPhone (see above), files on the iPhone, or a Chrome tab that a laptop shares.
- **Only with a Mac as host:** movies, and the Spotify app on that Mac, which you can control from RoomSync.
- **Keep the app open.** Locking the iPhone is fine. If you swipe the app away, the music stops for everybody.
- **Use a charger** for a long evening.
- **After an update of RoomSync** run the installer again: the iPhone hosts with the version that was here when you installed.

## Good to know

- **7 days.** With a free Apple ID an app runs for 7 days. Connect the iPhone and double-click the installer again: that gives a new 7 days and keeps your settings. With a paid developer account it is about a year.
- **3 apps.** An iPhone can have at most 3 apps from a free Apple ID. Such an Apple ID can also register only 10 apps in 7 days, and RoomSync counts as 2: the app and its part for the sound of other apps. Renewing once a week is no problem.
- **Something went wrong?** Run the installer again, it is safe. The details are in `data/iphone-install.log`. For a problem in the app itself, double-click **Get iPhone log.command**: it copies the app's own log (no sound, no keys) to `data/iphone-log`. That file stays on your Mac and names your devices and team, so look at it before you send it to anyone.
- **Another team or Apple ID?** Delete `data/iphone-team` and run the installer again.

## For developers

- `App/` holds the source (Objective-C, no storyboard, no asset catalog), `Broadcast/` the extension that gets the sound of other apps up to iOS 26, and `Shared/` what both use. From iOS 27 on the app does it itself, with ScreenCaptureKit; that needs Xcode 27 or newer. After adding or removing a file run `python3 make-project.py`, which writes `RoomSync.xcodeproj` again.
- `Icons/icon.svg` is the icon; `Icons/render.py` draws the PNG files from it.
- To work in Xcode, run the installer once and open its copy, `~/Library/Caches/RoomSync-iPhone/project/RoomSync.xcodeproj`. The project in this folder lacks two parts that the installer adds there: `Server/` (the RoomSync server) and `Frameworks/NodeMobile.xcframework` (Node.js for iOS, without the part for the simulator). The copy is made new each time, so keep your changes in this folder.
- The app's id follows from the team. No team is stored in this folder.
- The engine has no JIT and no ICU. Server code must do without `\p{...}` in regular expressions, `Intl`, `fetch` and WebAssembly; a test checks that.
- `THIRD-PARTY.md` lists the licences of what others made.
- Tests: `node --test test/iphone-installer.test.js` in the main folder.
