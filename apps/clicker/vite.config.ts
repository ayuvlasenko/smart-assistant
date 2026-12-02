import { defineConfig } from "vite";

const webappUrl = process.env.WEBAPP_URL;

export default defineConfig({
    base: "/clicker/",
    clearScreen: false,
    server: {
        allowedHosts: webappUrl ? [new URL(webappUrl).hostname] : [],
        proxy: {
            "/api": {
                target: "http://localhost:3020",
                ws: true,
            },
        },
    },
});
