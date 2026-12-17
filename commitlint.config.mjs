// commitlint.config.mjs
const CommitsConfiguration = {
    // ------------------------------------------------------------------
    // Extends
    // ------------------------------------------------------------------
    // Inherit the standard configuration from Conventional Commits.
    // This provides a baseline set of rules (e.g., subject-case, body-max-line-length)
    // so we don't have to define everything from scratch.
    extends: ['@commitlint/config-conventional'],

    // ------------------------------------------------------------------
    // Rules
    // ------------------------------------------------------------------
    // Override or extend specific rules to customize validation logic.
    rules: {
        // Rule: 'type-enum'
        // Purpose: Defines the allowed "types" at the start of a commit message.
        // Format: <type>(<scope>): <subject>
        // Example: "feat(auth): add login support"
        'type-enum': [
            // Level [0..2]: 0 = Disable, 1 = Warning, 2 = Error
            2,
            // Applicability: 'always' enforces the rule, 'never' inverts it.
            'always',
            // The array of allowed values for <type>
            [
                // --- Standard Conventional Commits Types ---
                'feat',     // Features: A new feature (triggers MINOR version bump)
                'fix',      // Bug Fixes: A bug fix (triggers PATCH version bump)
                'docs',     // Documentation: Documentation only changes
                'style',    // Styles: Changes that do not affect the meaning of the code (white-space, formatting, etc)
                'refactor', // Refactor: A code change that neither fixes a bug nor adds a feature
                'test',     // Tests: Adding missing tests or correcting existing tests
                'chore',    // Chores: Other changes that don't modify src or test files

                // --- Custom Types ---
                'config',   // Configuration: Changes to internal configuration files (e.g., .idea, .vsconfig, .editorconfig)
                'perf',     // Performance: A code change that improves performance
                'build',    // Build: Changes that affect the build system or external dependencies (npm, webpack, etc.)
                'ci',       // CI: Changes to our CI configuration files and scripts (GitHub Actions, etc.)
                'db',       // Database: Database related changes (migrations, schema updates)
                'init',     // Init: Initial commit or project initialization
                'revert',   // Revert: Reverts a previous commit
            ],
        ],
    },
};

export default CommitsConfiguration;
