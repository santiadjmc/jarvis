# Process manager

`npm run start:managed` runs the server through the bundled `tsx` and restarts it when it dies. It keeps its pid, status and failure files in `<data dir>/run`, so it behaves the same from any working directory. `jarvis status` shows its state.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PM_MAX_RESTARTS` | `5` | Restarts before giving up. |
| `PM_RESTART_DELAY` | `3000` | Delay between restarts (ms). |
| `PM_HANG_TIMEOUT` | `0` (off) | Restart if there is no output for this many ms. |
| `PM_WEBHOOK_URL` | *(none)* | Webhook (Discord-style JSON `content`) notified when the server exhausts its restarts. |

The data directory is set by `JARVIS_DATA_DIR`, see [configuration](configuration.md).
