import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveWebappUrl } from "./webapp-url.js";

void describe("resolveWebappUrl", () => {
    void it("builds the URL of production on the domain itself", () => {
        assert.equal(
            resolveWebappUrl(
                {
                    DOMAIN: "https://smart.example",
                    ENVIRONMENT: "production",
                    RESOURCE_NAME: "main",
                },
                "clicker",
                "42",
            ),
            "https://smart.example/clicker/?bot=42",
        );
    });

    void it("builds the URL of a preview on the subdomain of its resource", () => {
        assert.equal(
            resolveWebappUrl(
                {
                    DOMAIN: "https://smart.example",
                    ENVIRONMENT: "preview",
                    RESOURCE_NAME: "pr-31",
                },
                "clicker",
                "42",
            ),
            "https://pr-31.smart.example/clicker/?bot=42",
        );
    });

    void it("takes the origin from WEBAPP_URL when it is set", () => {
        assert.equal(
            resolveWebappUrl(
                {
                    DOMAIN: "https://smart.example",
                    ENVIRONMENT: "preview",
                    RESOURCE_NAME: "local",
                    WEBAPP_URL: "https://tunnel.example",
                },
                "clicker",
                "42",
            ),
            "https://tunnel.example/clicker/?bot=42",
        );
    });
});
