# Dependency Advisor

Dependency Advisor is a Visual Studio Code extension for inspecting existing dependencies and discovering new ones for software projects. It currently supports Maven projects, with functionality for inspecting POM files, analyzing effective dependency configurations, understanding direct and transitive dependency relationships, and searching Maven Central for available artifacts and published versions.

The goal of Dependency Advisor is to help developers make more informed decisions when adding and managing dependencies. By bringing project configuration and package information together, it aims to help developers of all experience levels identify relevant libraries, understand how they fit into their projects, and choose appropriate versions with greater confidence.

**This project is currently under active development.** Maven is the first supported ecosystem, with plans to expand to other build systems and package managers.

## Current Features

### Maven Project Inspection

- Detects workspace folders currently open in VS Code.
- Searches workspace folders for `pom.xml` files.
- Parses Maven POM files and extracts project information, including `groupId`, `artifactId`, and `version`.
- Identifies parent POM information.
- Extracts declared dependencies, their versions, and scopes.
- Identifies dependency management declarations.

### Maven Environment Detection

- Detects an available Maven environment.
- Prefers the project's Maven Wrapper when available, otherwise uses an installed Maven executable.
- Reports the detected Maven executable and its source.

### Effective POM Analysis

- Generates Maven's Effective POM to account for inherited project configuration and dependency management.
- Parses effective dependency information, including versions supplied through dependency management.
- Uses the original POM alongside effective Maven information to analyze declared dependencies.

### Dependency Tree Analysis

- Generates the Maven dependency tree.
- Identifies resolved direct and transitive dependencies.
- Reports dependency versions and scopes.
- Displays transitive dependency paths to help explain how dependencies are introduced into a project.

### Maven Central Artifact Discovery

Integrates with the public Maven Central Search API to help developers discover available Maven artifacts.

- Searches Maven Central using artifact names or Maven Central query syntax.
- Supports searches using group IDs and artifact IDs.
- Displays paginated search results.
- Provides artifact information, including group ID, artifact ID, latest version, and packaging.
- Allows users to explore an artifact's published versions.
- Supports pagination when browsing published versions.
- Allows users to copy Maven coordinates for an artifact or a specific version.

### Maven Execution Approval

Maven execution requires explicit user approval.

Maven may execute project-configured plugins and download artifacts, so Dependency Advisor asks before running Maven analysis. Only approve execution for projects and workspaces you trust.

### Output

Project inspection and dependency analysis results are currently displayed in the **Dependency Advisor** Output channel in VS Code.

## Requirements

- Visual Studio Code 1.145.0 or later.
- Node.js and npm for development.
- Apache Maven installed or a Maven Wrapper available in the project for Maven-based analysis.

Basic POM parsing and Maven Central searches do not require local Maven execution. Effective POM generation and dependency tree analysis require an available Maven environment.

An internet connection is required for Maven Central searches.

## Getting Started

### Clone the repository

```bash
git clone https://github.com/Nick-dev-0/dependency-advisor-vscode.git
cd dependency-advisor-vscode
```

### Install dependencies

```bash
npm install
```

### Open the project

```bash
code .
```

### Run the extension

1. Open the project in VS Code.
2. Press `F5` to launch the Extension Development Host.
3. Open a Maven project containing one or more `pom.xml` files.
4. Open the Command Palette with `Ctrl + Shift + P`.
5. Run one of the available commands:

   - **Dependency Advisor: Inspect Current Project**
   - **Dependency Advisor: Search Maven Central**

6. View inspection results in the **Dependency Advisor** Output channel, or browse Maven Central search results directly in VS Code.

When Maven analysis is available, the extension will ask for permission before executing Maven.

## Testing

Run the unit tests:

```bash
npm test
```

This runs TypeScript compilation, ESLint checks, and the unit test suite.

Run the VS Code extension tests:

```bash
npm run test:extension
```

Additional development commands:

```bash
npm run compile
npm run lint
npm run watch
```

## Planned Work

Dependency Advisor is being developed incrementally. Future improvements include:

- Project-aware dependency recommendations based on existing project configuration.
- AI-assisted dependency discovery using natural language requests and relevant project context.
- Exploring artifact compatibility with the project's Java and Maven configuration.
- Checking dependencies against known vulnerability databases such as OSV.
- Investigating package health, release history, and software supply-chain information.
- Providing additional dependency details and recommendations before modifying project files.
- Supporting other build systems and package ecosystems, such as Gradle and npm.
- Exploring support for additional development environments beyond VS Code.

These are planned capabilities and are not currently implemented.

## Development

This project is developed incrementally, with an emphasis on understanding Maven dependency management, maintaining reliable analysis functionality, and building features that help developers make informed dependency decisions.

Suggestions, feedback, and bug reports are welcome through the repository's GitHub Issues.

Repository: [Nick-dev-0/dependency-advisor-vscode](https://github.com/Nick-dev-0/dependency-advisor-vscode)

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0**.

Use, modification, and distribution are permitted only for purposes allowed by the license. Commercial use requires separate permission from the copyright holder.

See [LICENSE](LICENSE.md) for the full license terms.

Commercial licensing inquiries can be directed to [Nick-dev-0](https://github.com/Nick-dev-0).