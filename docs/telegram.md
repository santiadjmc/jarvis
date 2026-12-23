# Telegram

Jarvis can answer you in your own Telegram chat. It is a private line for the owner, not a bot for other people: every update from any other chat is ignored and logged.

The bot uses long polling, so the server does not need a public address or a webhook.

## Set it up

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. Copy the token it gives you.
2. Put the token in the server's `.env`:

   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   ```

3. Restart Jarvis. Without a token the channel stays off.

## Pair your chat

You can skip this step by setting `TELEGRAM_OWNER_CHAT_ID` to your numeric chat id.

Otherwise, pair from Telegram:

1. Open **Settings** in the desktop app. The Telegram section shows a code such as `/start ABCD-2345`. The same code is printed in the server log when Jarvis starts.
2. Open your bot in Telegram and send that line.
3. The bot answers "Paired" and the section switches to the paired state.

Codes last 30 minutes and work once. Five wrong attempts replace the code. **New code** in Settings makes a fresh one, and **Unpair** forgets the chat so another one can pair. Only private chats can pair.

## What you can do

- **Text** goes through the same assistant as the app, in a conversation of its own for Telegram. Send `/cancel` to stop a reply that is still running.
- **Voice notes** are converted with ffmpeg, transcribed by the server's speech-to-text engine and answered in text. Install ffmpeg and set up speech-to-text as described in [configuration](configuration.md#voice-server-stt-and-tts). With **Voice note replies** on, and text-to-speech enabled, the answer to a voice note also comes back as a voice note.
- **Approvals** work as in the app. When an action needs your approval, the bot sends the tool and its arguments with **Approve** and **Deny** buttons. Your autonomy level is the same one set in the app: nothing changes about what asks and what does not.
- **Alerts** from the watcher engine arrive in the chat with **Got it** and **Snooze** buttons, and quiet hours apply as everywhere else. Turn them off with **Send alerts to Telegram**.

## Settings

| Where | Key | Meaning |
| --- | --- | --- |
| `.env` | `TELEGRAM_BOT_TOKEN` | Required. |
| `.env` | `TELEGRAM_OWNER_CHAT_ID` | Optional fixed owner. |
| `.env` | `TELEGRAM_VOICE_REPLIES` | Default for voice note replies. |
| `.env` | `TELEGRAM_ENABLED` | `0` switches the channel off. |
| Settings screen | Talk to Jarvis on Telegram | Turns the channel on or off. |
| Settings screen | Voice note replies | Overrides `TELEGRAM_VOICE_REPLIES`. |
| Settings screen | Send alerts to Telegram | Delivers watcher alerts to the chat. |

The Settings section is only shown to the admin key. It reads and writes the `telegram` key of the WebSocket `config` message.
