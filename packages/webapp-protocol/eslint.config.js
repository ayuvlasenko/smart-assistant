import typescriptParser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import baseConfig from "../../eslint.config.js";

export default defineConfig([
    ...baseConfig,
    {
        files: ["**/*.ts"],
        languageOptions: {
            parser: typescriptParser,
            parserOptions: {
                project: `${import.meta.dirname}/tsconfig.json`,
                sourceType: "module",
            },
        },
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        {
                            name: "@sinclair/typebox",
                            importNames: ["Type"],
                            message:
                                "Import each builder by its name: Type puts every builder into the bundle of a page.",
                        },
                    ],
                },
            ],
        },
    },
]);
