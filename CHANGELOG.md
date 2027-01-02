# Changelog

All notable changes to Dependency Advisor are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/).

## [1.0.0] - 2027-01-01

The first release.

### Projects

- Maven projects, with the Effective POM, the dependency tree and the resolved JARs, including builds with several modules.
- Gradle projects with Kotlin or Groovy build scripts and version catalogs, including builds with several modules.
- npm, pnpm and Yarn projects with workspaces, read from their files without running anything.
- Folders can be left out of the inspection.

### Vulnerabilities

- Checks against OSV for one project or all projects, including transitive dependencies.
- An automatic check with a count in the status bar, which you can turn off.
- Warnings on the lines of your build files.
- Advice on which version to move to.
- Ignored findings for yourself, or shared with your team in `.dependency-advisor.json`.

### Licenses and SBOM

- A license check that lists libraries that need a look, including ones that do not usually combine with the GPL or AGPL.
- SBOM export as CycloneDX 1.6 JSON.

### Recommendations

- Ask for a library in plain words and get answers that were looked up on Maven Central or the npm registry and checked against your project.
- Works with OpenAI, Anthropic or an OpenAI-compatible server, with your own API key.
- Notes on Java compatibility, license and project health, and for npm on ES modules and Node versions.

### Java

- Checks the class files of your dependencies against the Java version your project targets.
- Maven Central search from inside VS Code.
