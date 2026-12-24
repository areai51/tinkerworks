import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(async ({ mode }) => {
	// `vite web --mode mock` serves the API from web/mock instead of proxying to the real server.
	const mock = mode === "mock" ? (await import("./mock/plugin.ts")).mockApi() : undefined;
	return {
		plugins: [react(), mock],
		build: { outDir: "../dist/web", emptyOutDir: true },
		server: mock ? {} : { proxy: { "/api": "http://127.0.0.1:4400" } },
	};
});
