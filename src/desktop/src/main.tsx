import "@fontsource-variable/inter";
import "@fontsource-variable/space-grotesk";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/ui.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/screens.css";
import "./styles/presence.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createTauriBridge } from "./lib/bridge";
import { createConnectionStore } from "./state/connectionStore";
import { createUiStore } from "./state/uiStore";

const bridge = createTauriBridge();
const connection = createConnectionStore(bridge);
const ui = createUiStore();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App connection={connection} ui={ui} bridge={bridge} />
  </StrictMode>,
);
