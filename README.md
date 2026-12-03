# Dependency Advisor

Dependency Advisor is a Visual Studio Code extension I'm developing to help developers inspect and understand the dependencies used in their Maven projects.

The goal is to make dependency information easier to explore by bringing together declared dependencies, resolved versions, and dependency relationships in one place. Future development will focus on package discovery, security information, and project-aware dependency recommendations.

**This project is currently under active development.** It is focused on Maven functionality before expanding to other package managers.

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

- Can generate Maven's Effective POM to account for inherited project configuration and dependency management.
- Parses effective dependency information, including versions supplied through dependency management.
- Uses the original POM alongside effective Maven information to analyze declared dependencies.

### Dependency Tree Analysis

- Generates the Maven dependency tree.
- Identifies resolved direct and transitive dependencies.
- Reports dependency versions and scopes.
- Displays transitive dependency paths to help explain how dependencies are introduced into a project.

### Maven Execution Approval

Maven execution requires explicit user approval.

Maven may execute project-configured plugins and download artifacts, so Dependency Advisor asks before running Maven analysis. Only approve execution for projects and workspaces you trust.

### Output

Inspection results are currently displayed in the **Dependency Advisor** Output channel in VS Code.

## Maven Central Integration

Public Maven Central artifact discovery is currently being developed.

The codebase includes:

- A client for querying the public Maven Central Search API.
- Response models for Maven Central search results.
- An artifact service that translates API results into Dependency Advisor's internal artifact model.

This is the foundation for future artifact discovery functionality. A user-facing search command and interface have not been implemented yet.

## Requirements

- Visual Studio Code 1.145.0 or later.
- Node.js and npm for development.
- Apache Maven installed or a Maven Wrapper available in the project for Maven-based analysis.

Basic POM parsing does not require Maven execution. Effective POM generation and dependency tree analysis require an available Maven environment.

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
5. Run **Dependency Advisor: Inspect Current Project**.
6. View the results in the **Dependency Advisor** Output channel.

When Maven analysis is available, the extension will ask for permission before executing Maven.

## Testing

Run the unit tests:

```bash
npm test
```

This runs the TypeScript compilation, ESLint checks, and unit test suite.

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

Dependency Advisor is being developed incrementally. Planned improvements include:

- Completing Maven Central artifact discovery and integrating it into the VS Code experience.
- Exploring artifact versions and additional package metadata.
- Checking dependencies against known vulnerability databases such as OSV.
- Investigating package health and software supply-chain information.
- Providing project-aware dependency recommendations.
- Improving how dependency analysis results are presented and explained.
- Exploring support for additional ecosystems such as Gradle and npm.

These are planned capabilities and are not currently implemented.

## Development

This project is developed incrementally, with an emphasis on keeping the Maven inspection and analysis functionality reliable before expanding into additional features.

Suggestions, feedback, and bug reports are welcome through the repository's GitHub Issues.

Repository: [Nick-dev-0/dependency-advisor-vscode](https://github.com/Nick-dev-0/dependency-advisor-vscode)

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0**.

Use, modification, and distribution are permitted only for purposes allowed by the license. Commercial use requires separate permission from the copyright holder.

See [LICENSE](LICENSE) for the full license terms.

Commercial licensing inquiries can be directed to [Nick-dev-0](https://github.com/Nick-dev-0).