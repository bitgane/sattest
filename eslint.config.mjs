import typescriptEslint from "typescript-eslint";

export default [{
    files: ["**/*.ts"],
}, {
    plugins: {
        "@typescript-eslint": typescriptEslint.plugin,
    },

    languageOptions: {
        parser: typescriptEslint.parser,
        ecmaVersion: 2022,
        sourceType: "module",
    },

    rules: {
        "@typescript-eslint/naming-convention": ["warn", {
            selector: "import",
            format: ["camelCase", "PascalCase"],
        }],

        curly: "warn",
        eqeqeq: "warn",
        "no-throw-literal": "warn",
        semi: "warn",
        // Notifications render [text](command:…) as clickable links. Every
        // message must go through src/util/notify.ts, which neutralises them.
        "no-restricted-syntax": ["error", {
            selector: "MemberExpression[property.name=/^show(Error|Warning|Information)Message$/]",
            message: "Use showError/showWarning/showInfo from src/util/notify.ts.",
        }],
    },
}, {
    // Type-aware checks on production code: an unawaited promise there is a
    // lost error or an unordered write.
    files: ["src/**/*.ts"],
    ignores: ["**/*.test.ts", "src/jest.setup.ts", "src/__mocks__/**", "src/testing/**"],
    languageOptions: {
        parserOptions: { project: "./tsconfig.json" },
    },
    rules: {
        "@typescript-eslint/no-floating-promises": "error",
        "@typescript-eslint/no-misused-promises": "error",
        // Diagnostics go through src/util/log.ts, to the Sattest output channel.
        "no-console": "error",
    },
}, {
    files: ["src/util/log.ts"],
    rules: {
        "no-console": "off",
    },
}, {
    files: ["**/*.test.ts", "src/jest.setup.ts", "src/__mocks__/**"],
    rules: {
        "no-restricted-syntax": "off",
    },
}];