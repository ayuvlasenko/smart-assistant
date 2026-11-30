import { defineConfig } from "vite";

export default defineConfig({
    base: "/clicker/",
    clearScreen: false,
    server: {
        proxy: {
            "/api": {
                target: "http://localhost:3020",
                ws: true,
            },
        },
    },
});
