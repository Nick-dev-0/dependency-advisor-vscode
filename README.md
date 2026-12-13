<p align="center">
  <img src="images/dependency-advisor-banner.png" alt="Dependency Advisor banner" width="100%">
</p>

# Dependency Advisor

Dependency Advisor is a Visual Studio Code extension for understanding the dependencies a software project already has and for discovering new ones. It currently supports Maven projects. It reads your POM files, builds Maven's effective view of the project, maps direct and transitive dependencies, checks the bytecode of the resolved JARs against your project's Java target, and searches Maven Central for artifacts and versions.

The goal is to help developers of all experience levels make more informed decisions when adding and managing dependencies, by bringing project configuration, resolved dependency data and package information together in one place.

**This project is under active development.** Maven is the first supported ecosystem, with plans to expand to other build systems and package managers.

## Table of contents

- [Features](#features)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Getting started](#getting-started)
- [Commands and settings](#commands-and-settings)
- [How a project inspection works](#how-a-project-inspection-works)
- [Performance and the JAR inspection cache](#performance-and-the-jar-inspection-cache)
- [Project structure](#project-structure)
- [Testing](#testing)
- [Planned work](#planned-work)
- [Development](#development)
- [License](#license)

## Features

### Maven project inspection

- Detects the workspace folders open in VS Code and finds every `pom.xml` in them.
- Parses each POM: `groupId`, `artifactId`, `version`, parent POM, declared dependencies (versions and scopes) and dependency management.
- Runs automatically the first time a `pom.xml` becomes the active editor, and on demand with the **Inspect Current Project** command.
- Discards its results and asks you to run it again if a POM or workspace folder changes while an inspection is running, so stale data is never shown as current.

### Maven environment detection and approval

- Prefers the project's Maven Wrapper and otherwise uses an installed Maven executable. The detected executable and its source are reported.
- **Maven is never run without your approval.** Maven can execute project-configured plugins and download artifacts, so the extension asks first. Only approve execution for projects and workspaces you trust.

### Effective POM analysis

- Generates Maven's Effective POM so inherited configuration and dependency management are taken into account.
- Resolves versions supplied through dependency management and property references.
- Reports the project's Java compiler configuration (`release`, `source` and `target`) and where each value comes from, and flags conflicting settings, unresolved property references and settings that only appear in plugin management.

### Dependency tree analysis

- Generates the Maven dependency tree and identifies resolved direct and transitive dependencies with their versions and scopes.
- Shows the dependency path that explains how each transitive dependency enters the project.

### Dependency JAR inspection and Java bytecode compatibility

For the project's runtime classpath, Dependency Advisor reads every resolved JAR and records the class file version of each class. It then compares them with the Java target configured in the project.

- Counts class files, base classes, multi-release JARs and invalid class entries.
- Selects classes the way the Java runtime does for multi-release JARs: the highest release that does not exceed the target wins.
- Reports how many JARs and class files are compiled for a newer Java release than the project's target, and names the dependencies most likely to be incompatible.
- Detects preview class files and class file versions that do not match their release.
- Reports the highest bytecode version in the dependency set and which dependency it comes from.
- Matches each JAR back to its Maven coordinates.
- Skips `module-info.class` in the comparison for targets below Java 9, because the JVM ignores it there.

### Maven Central artifact discovery

Search the public Maven Central Search API from inside VS Code.

- Search by artifact name, `groupId`, `artifactId` or Maven Central query syntax.
- Browse paginated results with the group ID, artifact ID, latest version and packaging.
- Open an artifact to see its published versions, with pagination.
- Copy the Maven coordinates of an artifact or of a specific version.
- See whether an artifact is already a direct dependency, a transitive dependency (with its dependency path) or not present in each inspected project.

### Output

Inspection results are written to the **Dependency Advisor** Output channel. Progress is shown as a notification while Maven runs and while JARs are inspected.

## Requirements

- Visual Studio Code 1.145.0 or later.
- Node.js and npm for development.
- Apache Maven installed, or a Maven Wrapper in the project, for effective POM, dependency tree and JAR analysis.
- A JDK for Maven to run, and the project's dependencies available in your local Maven repository or downloadable.
- An internet connection for Maven Central searches.

Basic POM parsing and Maven Central searches do not require running Maven locally.

## Getting started

```bash
git clone https://github.com/Nick-dev-0/dependency-advisor-vscode.git
cd dependency-advisor-vscode
npm install
code .
```

1. In VS Code, press `F5` to launch the Extension Development Host. Use `Ctrl + F5` instead when you want to time an inspection, because an attached debugger slows it down.
2. Open a folder that contains a Maven project.
3. Open a `pom.xml` to start an automatic inspection, or run **Dependency Advisor: Inspect Current Project** from the Command Palette (`Ctrl + Shift + P`).
4. Approve Maven execution when asked.
5. Read the results in the **Dependency Advisor** Output channel.

## Commands and settings

| Command | What it does |
| --- | --- |
| **Dependency Advisor: Inspect Current Project** | Inspects the Maven projects in the open workspace. |
| **Dependency Advisor: Search Maven Central** | Searches Maven Central for artifacts and published versions. |
| **Dependency Advisor: Clear JAR Inspection Cache** | Deletes the stored JAR inspection results. |

| Setting | Default | Description |
| --- | --- | --- |
| `dependencyAdvisor.showInspectionOutput` | `false` | Show the Output channel automatically after an inspection. |

## How a project inspection works

1. Find the `pom.xml` files and parse them.
2. Detect Maven and ask for permission to run it.
3. Generate the Effective POM and read the Java compiler configuration.
4. Generate the dependency tree and the resolved runtime classpath (`dependency:list` with `-DincludeScope=runtime`).
5. Inspect the resolved JARs and compare their bytecode with the project's Java target.
6. Keep the results as project context, which the Maven Central search uses to show whether an artifact is already in the project.

If Maven is unavailable or you decline, the extension falls back to the information in the original POM.

## Performance and the JAR inspection cache

Reading thousands of class files from dozens of JARs used to dominate inspection time. On a Spring Boot project with 91 runtime JARs and about 58,800 class files:

| | Before | After |
| --- | --- | --- |
| First inspection in the extension host | about 27-36 s | about 4-7 s |
| Inspecting the same JARs again | about 27-36 s | about 0.2 s |

How it works:

- Each JAR is read into memory once, and only the version header of each class is decompressed. The ZIP parsing and its size validation still come from [yauzl](https://github.com/thejoshwolfe/yauzl).
- A JAR is turned into a small index of class file versions that does not depend on the Java target. The per-target comparison is calculated from that index.
- Indexes are cached on disk under the extension's global storage, keyed by the SHA-256 of the JAR contents. A changed JAR gets a new key and is inspected again. Corrupt or outdated cache files are ignored, and a failed cache write never fails an inspection.
- Cache entries unused for 90 days are removed automatically. Run **Clear JAR Inspection Cache** to remove them all at once.
- The Output channel reports how many JARs were reused, for example `JAR inspection cache: 91 reused, 0 inspected.`
- JARs larger than 256 MB are read as a stream and are not cached.

Timings are from one development machine and vary between runs.

## Project structure

```text
src/
  extension.ts                      Activation, commands, POM watching, inspection scheduling
  commands/                         Maven Central search command and its helpers
  maven/
    parser.ts                       POM parsing
    maven-environment.ts            Maven Wrapper / installed Maven detection
    maven-runner.ts                 Running Maven with timeouts and error details
    effective-pom.ts                Effective POM generation
    dependency-tree.ts              Dependency tree generation and parsing
    dependency-classpath.ts         Resolved runtime classpath
    maven-project-context*.ts       Project context, Java configuration and artifact lookup
    maven-project-inspector.ts      The inspection workflow and its Output
    maven-dependency-jar-inspector.ts   Inspects many JARs with limited concurrency
    jar-inspector.ts                Scans a JAR into an index and summarizes it per target
    buffer-zip-reader.ts            In-memory ZIP reader used by the JAR inspector
    jar-index-cache.ts              On-disk cache of JAR indexes
    maven-central-*.ts              Maven Central client and services
  models/                           Shared types
  test/unit/                        Unit tests
images/                             Banner and screenshots used by this README
```

## Testing

```bash
npm test
```

This compiles the project, runs ESLint and runs the unit tests. To run the VS Code integration tests:

```bash
npm run test:extension
```

Other development commands:

```bash
npm run compile
npm run lint
npm run watch
```

## Planned work

Dependency Advisor is being developed incrementally. Future improvements include:

- Project-aware dependency recommendations based on existing project configuration.
- AI-assisted dependency discovery using natural language requests and relevant project context.
- Deeper artifact compatibility checks against the project's Java and Maven configuration.
- Checking dependencies against known vulnerability databases such as OSV.
- Investigating package health, release history and software supply-chain information.
- Providing additional dependency details and recommendations before modifying project files.
- Supporting other build systems and package ecosystems, such as Gradle and npm.
- Exploring support for development environments beyond VS Code.

These are planned capabilities and are not currently implemented.

## Development

This project is developed incrementally, with an emphasis on understanding Maven dependency management, keeping the analysis reliable and building features that help developers make informed dependency decisions. Changes are made in small commits that can be measured and reverted separately.

Suggestions, feedback and bug reports are welcome through the repository's GitHub Issues.

Repository: [Nick-dev-0/dependency-advisor-vscode](https://github.com/Nick-dev-0/dependency-advisor-vscode)

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0**.

Use, modification and distribution are permitted only for purposes allowed by the license. Commercial use requires separate permission from the copyright holder.

See [LICENSE](LICENSE.md) for the full license terms.

Commercial licensing inquiries can be directed to [Nick-dev-0](https://github.com/Nick-dev-0).