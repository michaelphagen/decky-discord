# Decky Discord

Discord in Steam Game Mode, right from the Quick Access Menu!

I wanted to hop in Discord calls from my handheld without leaving Game Mode or running a whole desktop client next to my games. This plugin runs the official Discord web app in a hidden Steam browser tab and puts the things you actually need mid-game in the QAM. Everything else is one button away in the real Discord app.

## Features

- Voice: mute, deafen, leave a call, and push to talk on a controller button you pick (back grips work too)
- Microphone: input device, input volume, mic test, and input sensitivity
- Output: output device and volume
- Your status (Online, Idle, Do Not Disturb, Invisible) and "Playing <game>" for whatever is running, Steam or non-Steam
- Toasts for messages and incoming calls, with Accept/Decline
- A hotkey to open or hide the full Discord app, which you can drive with the controller
- Start automatically, or switch Discord off completely when you don't need it

## How it works

- The frontend creates a Steam browser tab for `discord.com/app`, keeps it hidden, and shows it full screen when you open it.
- The Python backend talks to that tab over Steam's CEF debug port and reads/drives the Discord client's own stores. The official web client does all of the network traffic, so there's no third-party API client and no token handling.
- Steam doesn't give the hidden tab microphone access, so the mic goes through a small WebRTC relay from Steam's own context. That trick comes from [Deckcord](https://github.com/marios8543/Deckcord), thanks to marios8543 and @aagaming!

## How to use

1. Build it (see below) and copy `dist`, `main.py`, `plugin.json`, `package.json`, `py_modules` and `LICENSE` into `~/homebrew/plugins/decky-discord` on your device, then restart Decky.
2. Open the QAM, go to Decky Discord, and press Open Discord.
3. Log in with your email and password or the QR code. Passkeys don't work in Steam's browser.
4. Close the tab and you're done! Your login sticks around across reboots.

## Building

```bash
pnpm install
pnpm run build
pnpm run test
```

## Donate

If you find this project useful and you would like to donate toward on-going development you can use the link below. Any and all donations are much appreciated!

[![Donate](https://img.shields.io/badge/Donate-PayPal-green.svg)](https://paypal.me/michaelphagen)
