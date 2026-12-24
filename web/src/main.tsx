import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/roboto";
import { App } from "./App.tsx";
import { dustButtons } from "./dust.ts";
import "./styles.css";

dustButtons();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
