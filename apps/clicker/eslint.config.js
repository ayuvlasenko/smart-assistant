import typescriptParser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import baseConfig from "../../eslint.config.js";

export default defineConfig([
    ...baseConfig,
    {
        files: ["**/*.ts", "**/*.tsx"],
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
                                "Import each builder by its name: Type puts every builder into the bundle of the page.",
                        },
                        {
                            name: "@sinclair/typebox/value",
                            importNames: ["Value"],
                            message:
                                "Import Check by its name: Value puts every function into the bundle of the page.",
                        },
                    ],
                },
            ],
        },
    },
]);
