<p align="center">
  <img src="images/dependency-advisor-banner.png" alt="Dependency Advisor banner" width="100%">
</p>

# Dependency Advisor

Dependency Advisor is a Visual Studio Code extension for understanding the dependencies a software project already has and for discovering new ones. It supports Maven, Gradle, npm, pnpm and Yarn projects. It maps direct and transitive dependencies, checks them for known vulnerabilities and licenses, and can recommend dependencies from a plain description of what you need. For Java projects it also checks the bytecode of the resolved JARs against your project's Java target and searches Maven Central for artifacts and versions.

The goal is to help developers of all experience levels make more informed decisions when adding and managing dependencies, by bringing project configuration, resolved dependency data and package information together in one place.

The guiding idea is that the model proposes and ordinary code verifies. Everything that is recommended has been looked up on Maven Central or the npm registry, and every claim that the project already has something is checked against your real dependency tree.

## Highlights

- **Know what is vulnerable.** A status bar item counts the libraries with known vulnerabilities and the findings are underlined in your build files. A check from the panel also says which version to move to.
- **See what you actually depend on.** Direct and transitive dependencies for Maven, Gradle, npm, pnpm and Yarn, with the path that brings each one in.
- **Check licenses and export an SBOM.** Find licenses that need a look and save a CycloneDX file.
- **Ask for a library in plain words.** Recommendations are looked up in the real registry and checked against your project. You bring your own AI provider.
- **Catch Java version problems.** JARs built for a newer Java than your project targets are flagged.

It never edits your project files, and Maven and Gradle only run after you approve it.

## Getting started

1. Install **Dependency Advisor** from the Extensions view in VS Code.
2. Open a folder with a Maven, Gradle, npm, pnpm or Yarn project.
3. Open a `pom.xml`, a Gradle build file or a `package.json`. The project is read, and you are asked before Maven or Gradle runs.
4. Open the **Dependency Advisor** view in the Activity Bar and press **Vulnerabilities in all projects**. You are asked once before anything is sent to [OSV](https://osv.dev).
5. To try recommendations, press **Set up** in the same view and choose your AI provider.

## Table of contents

- [Highlights](#highlights)
- [Getting started](#getting-started)
- [Features](#features)
- [AI assisted recommendations](#ai-assisted-recommendations)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Commands and settings](#commands-and-settings)
- [How a project inspection works](#how-a-project-inspection-works)
- [Performance and the JAR inspection cache](#performance-and-the-jar-inspection-cache)
- [Privacy and security](#privacy-and-security)
- [Project structure](#project-structure)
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
- **Maven and Gradle are never run without your approval.** Maven can execute project-configured plugins and download artifacts, so the extension asks first. Only approve execution for projects and workspaces you trust.

### Effective POM analysis

- Generates Maven's Effective POM so inherited configuration and dependency management are taken into account.
- Resolves versions supplied through dependency management and property references.
- Reports the project's Java compiler configuration (`release`, `source` and `target`) and where each value comes from, and flags conflicting settings, unresolved property references and settings that only appear in plugin management.

### Dependency tree analysis

- Generates the Maven dependency tree and identifies resolved direct and transitive dependencies with their versions and scopes.
- Shows the dependency path that explains how each transitive dependency enters the project.

### Gradle project inspection

- Finds every `settings.gradle` and `settings.gradle.kts` in the workspace folders.
- Runs the project's Gradle Wrapper (`gradlew`), or an installed Gradle from your `PATH` when there is no wrapper, with a small read only script that is passed on the command line and removed afterwards. No project file is changed. Build scripts are never parsed.
- **Nothing is run in an untrusted workspace.** Trust the workspace first, because building a project runs its code.
- **Gradle is never run without your approval.** Gradle runs the build scripts and plugins of the project and may download artifacts, so the extension asks first.
- Reads the dependency graph Gradle resolved for the compile, runtime and test classpaths. What only the tests use has the test scope, and is included in the vulnerability check of the project.
- Reads the Java version from the release option, the Java toolchain or the source and target compatibility settings, in that order. When a build sets none of them, Gradle uses the JDK it runs on, so the Java version shown may just be that JDK.
- Builds that have only a `build.gradle` or `build.gradle.kts` and no settings file are read too.
- Compares the dependency JARs with the Java version of the module. JARs that only the tests use are marked. Gradle may download JARs that are not on your computer yet.
- Tested with Gradle 7.6, 8.14 and 9.4. The read only script needs Gradle 7.4 or newer, and older versions may fail. Java 25 needs Gradle 9.1 or newer.
- Constraints from a platform or BOM that your build declares are used as managed versions. Versions that only the Spring dependency management plugin supplies are not seen, so the extension may show no version for those.
- Detects whether the project uses Kotlin or Groovy build scripts and whether it has a version catalog, so recommendations are written in the right form.
- Builds with several modules are read with one Gradle run. Each module with the Java plugin becomes a project of its own, and a root that only groups modules is left out. With several projects, the one that holds the open file is used, and the extension asks which one when no project holds it.
- A dependency on another module of the build, such as `project(":core")`, is followed, so what that module brings in is checked with the module that depends on it. Your own modules are not sent to OSV.
- The version catalog is looked for in the folder of the build, and the build file of each module decides between Kotlin and Groovy.
- A library that other modules already use is offered at their version, so the modules stay consistent. The model is told the names and versions of those libraries.
- When the version catalog already has the recommended library at that version, the snippet only has the line for the build file.
- Included builds, `buildSrc`, Android modules and Kotlin Multiplatform modules are not read. Modules whose folder is outside the build folder are skipped with a note.
- A project without a Gradle Wrapper and with no installed Gradle is skipped with a note.
- When a workspace has both Maven and Gradle projects, the panel shows a **Build tool** dropdown so you choose which one recommendations and checks use. Only the chosen build tool is run, and the other one is left alone until you choose it. The dropdown follows the workspace, so it appears or goes away when you add or delete a `pom.xml` or a Gradle build file.

### npm, pnpm and Yarn project inspection

- Reads `package.json` with `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `yarn.lock`. No command is run and nothing is installed, so it also works in an untrusted workspace.
- Lists the direct dependencies and counts everything installed, with what is only used for development counted apart. Workspaces and aliases are understood.
- Needs a lockfile from npm 7 or newer, pnpm 8 or newer or Yarn. Without one you are asked to run `npm install`, `pnpm install` or `yarn install`.
- When a folder has lockfiles of more than one tool, the tool named by `packageManager` in `package.json` decides. Without it, the one that installed `node_modules` does.
- Checks every installed package against OSV, with a newer release to move to where one exists. Warnings are added to the lines of `package.json`. Malicious package reports count as critical.
- Finding newer releases sends the names of the vulnerable packages to `registry.npmjs.org`, after you agree once.
- The license check reads the lockfile and `node_modules`, so nothing is sent and there is nothing to agree to. pnpm and Yarn lockfiles and lockfiles from npm 7 and 8 hold no licenses, so the packages have to be installed. For Yarn 2 and newer with Plug'n'Play, which has no `node_modules`, licenses are read from the zips in `.yarn/cache` or in the cache Yarn shares between projects, in its default place. For pnpm and Yarn, packages that are not installed on your computer, such as builds for other operating systems, are listed apart.
- Recommendations suggest npm packages. See [AI assisted recommendations](#ai-assisted-recommendations) for how they differ.

### Dependency JAR inspection and Java bytecode compatibility

For the runtime classpath of a Maven project, and the compile, runtime and test classpaths of a Gradle project, Dependency Advisor reads every resolved JAR and records the class file version of each class. It then compares them with the Java target configured in the project.

- Counts class files, base classes, multi-release JARs and invalid class entries.
- Selects classes the way the Java runtime does for multi-release JARs: the highest release that does not exceed the target wins.
- Reports how many JARs and class files are compiled for a newer Java release than the project's target, and names the dependencies most likely to be incompatible.
- Detects preview class files and class file versions that do not match their release.
- Reports the highest bytecode version in the dependency set and which dependency it comes from.
- Matches each JAR back to its Maven coordinates.
- Keeps what it read in the same cache for Maven and Gradle, so a JAR is only read again when it changes.
- Skips `module-info.class` in the comparison for targets below Java 9, because the JVM ignores it there.

### Vulnerability check

- **Known vulnerabilities.** **Check vulnerabilities** in the panel looks up every dependency of a project, including transitive ones, in the free [OSV](https://osv.dev) database. Every recommendation has a button for the same check. You are asked once before the first one. Results are remembered for a day.
- **Automatic check.** After you agreed once, the check also runs by itself when a project is read, and again when an npm, pnpm or Yarn project changes. A status bar item shows how many libraries have known vulnerabilities, and clicking it shows the results in the panel. Maven and Gradle are never run by themselves for this, so the status bar says **Check again** when their files change. You can turn the automatic check off with `dependencyAdvisor.ai.checkVulnerabilitiesAutomatically`.
- **All projects at once.** **Vulnerabilities in all projects** in the panel checks every project that was inspected, whatever its build tool. Each library version is looked up once and the findings are listed under the project they belong to.
- **Safe upgrade advice.** After the project check, each vulnerable dependency says which version to move to. It suggests the lowest release that OSV lists no known vulnerabilities for, prefers one another project in the workspace already uses, and checks that it runs on your Java version. When no version does both, it says so and names the best one that runs. To do this, newer versions of those dependencies are also looked up on OSV and Maven Central. Advice is given for up to 10 dependencies.
- **Warnings in build files.** Each vulnerable dependency is underlined in `pom.xml`, `build.gradle`, `build.gradle.kts`, `libs.versions.toml` or `package.json`. After a check from the panel, the upgrade advice is there when you hover over it. One that arrives through another dependency is shown on the line of that dependency. The warnings are also in the Problems panel, and they go away when you edit the file. No file is changed.
- **Ignore a finding.** Use the **Ignore** button in the project check, or the quick fix on an underlined line, to hide a vulnerability you have decided to accept. It applies to every version of that library, is remembered for this workspace only and is not shared with your team. **Dependency Advisor: Show Ignored Vulnerabilities** brings it back. The result says how many are hidden.
- **Share ignored findings with your team.** See [Shared ignore list](#shared-ignore-list).

### Shared ignore list

Add a file called `.dependency-advisor.json` to the top of your project folder and commit it, and everyone who checks the project hides the same findings. You write the file yourself. The extension reads it and never creates or changes it.

```json
{
  "ignore": [
    { "library": "lodash", "id": "GHSA-35jh-r3h4-6jhm", "reason": "We never call template" },
    { "library": "org.apache.logging.log4j:log4j-core", "id": "GHSA-jfh8-c2jp-5v3q" }
  ]
}
```

- `library` is the name shown in the results without the version. That is `group:artifact` for Maven and Gradle and the package name for npm.
- `id` is the identifier shown on the finding.
- `reason` is optional and is there for your team.

An entry applies to every version of that library. The result of a check says how many findings the file hid. The file is only used in a trusted workspace, and it cannot hide a malicious package report. Run the check again after you edit it. The **Ignore** button still works and only affects your computer.

### Leaving folders out

The `dependencyAdvisor.excludedFolders` setting keeps projects in chosen folders, such as test fixtures, out of the inspection and the checks. Put it in your user settings, or in `.vscode/settings.json` to share it with your team. A workspace setting only counts once you trust the workspace.

```json
{
  "dependencyAdvisor.excludedFolders": ["test-fixtures", "examples/old", "sample-*"]
}
```

- A name such as `test-fixtures` matches a folder of that name anywhere.
- A path such as `examples/old` starts at the top of the workspace folder.
- `*` stands for any part of one folder name.

The Output channel says how many files or projects were left out. A module that a larger build includes is still part of that build. Maven and Gradle still build it, and in all three build tools its libraries are still checked through any project that depends on it. An excluded module that nothing depends on is not checked.

### License check

**Check licenses** in the panel, or the **Dependency Advisor: Check Dependency Licenses** command, checks the license of every dependency of a project. The panel lists the libraries that need a look, and the full report goes to the Output channel. For Maven and Gradle they are looked up on `api.deps.dev`. For npm, pnpm and Yarn they are read from your own files, and the points below about deps.dev do not apply.

- Compares them with the license in the project's `LICENSE` or `COPYING` file. Without a file, the license declared in `package.json` or a POM is used. Without a recognised one, the project is treated as permissive.
- When your project uses the GPL or AGPL, it also names libraries whose license does not usually combine with it, following the [GNU license list](https://www.gnu.org/licenses/license-list.html). Apache 2.0 with GPL 2 is one example. Development tools are left out of this.
- A notification tells you when a library can require sharing your source or can clash.
- Lists libraries that can require you to share your own source first, then those with lighter conditions and those with no clear license.
- When a library lists several licenses without saying how they relate, the strictest one counts.
- Licenses come from deps.dev, which reads what each package declares. When it cannot name a license, the library's POM and its parent POMs are read from Maven Central.
- License information is not legal advice. Check the license and terms of anything you rely on yourself.

### SBOM export

**Dependency Advisor: Export SBOM** saves a list of everything a project depends on to a file you choose. It uses [CycloneDX](https://cyclonedx.org/) 1.6 JSON, a standard format that security and license tools can read.

- Lists each library with its version, package URL and what depends on it. Test and development libraries are marked as excluded from runtime.
- For npm, pnpm and Yarn it adds the licenses it finds in your own files. For Maven and Gradle it adds what **Check licenses** last found, so run that first. Nothing is looked up during the export.
- Nothing is sent anywhere. The file is built from the inspection.
- Includes the modules of your own build, so read the file before sharing it.
- For Maven and Gradle a library that several others use may be linked under only one of them, as the build tool's tree lists it.

### Maven Central artifact discovery

Search the public Maven Central Search API from inside VS Code.

- Search by artifact name, `groupId`, `artifactId` or Maven Central query syntax.
- Browse paginated results with the group ID, artifact ID, latest version and packaging.
- Open an artifact to see its published versions, with pagination.
- Copy the Maven coordinates of an artifact or of a specific version.
- See whether an artifact is already a direct dependency, a transitive dependency (with its dependency path) or not present in each inspected project.

### Output

Inspection results are written to the **Dependency Advisor** Output channel. Progress is shown as a notification while Maven runs and while JARs are inspected.

## AI assisted recommendations

Describe what you need in your own words, for example `parse CSV files` or `store files in a local database`, and Dependency Advisor suggests Maven dependencies or npm packages that fit your project. You bring your own AI provider. There is no Dependency Advisor server.

### How it works

1. **Plan.** The model reads a short summary of your project and your request, then proposes search terms and well known artifacts.
2. **Retrieve.** Suggested artifacts are read from Maven Central's metadata files, and search terms go to the Maven Central search index. Up to 12 candidates are kept. Names that do not exist are discarded.
3. **Check the facts.** Each candidate is compared with your project. It is marked as a direct dependency, a transitive dependency or not present, and the version your project already manages is used when there is one. The newest release, its date and the number of releases are shown.
4. **Rank.** The model picks from the real candidates only, and its answer is validated before it is used.

For an npm, pnpm or Yarn project the same steps run against the npm registry. Suggested names and search terms go to `registry.npmjs.org`, after you agree once. Packages that do not exist, are deprecated, are flagged as insecure by the registry or have no stable release are left out. Each card shows the license, the downloads in the last month and whether TypeScript types are included. A package that only offers ES modules says so, and so does one that needs a newer Node than the `engines` field of your `package.json` allows. The Java compatibility and deps.dev points below are for Maven and Gradle only.

### What you get

- Up to five recommendations with a reason, a downside when there is one, a confidence level, the scope and a copyable snippet in the form of your build tool.
- **"You can already do this."** When your project already covers the request, for example testing through `spring-boot-starter-test`, you are told so instead of being offered a duplicate. The claim is checked against your dependency tree, and a **Show alternatives** button searches for other options.
- **Follow up questions.** If the request is too vague, the model asks one short question and remembers the last few exchanges until you get a recommendation. **Start over** in the panel forgets them.
- **Java compatibility.** The JAR of each recommended version is downloaded from Maven Central and its class files are compared with the Java version your project targets. A version built for a newer Java is flagged, and the newest older release that fits is suggested. This can be turned off with `dependencyAdvisor.recommendations.checkJavaCompatibility`.
- **Package info.** Under **View more info** on each card, the Java compatibility and package info of the version are listed. Each recommended version is looked up on [deps.dev](https://deps.dev), a free service run by Google. The package info shows its license, whether it is marked as deprecated, the OpenSSF Scorecard of its source repository, and the stars and open issues there. You are asked once before the first lookup, and answers are remembered for a week. This can be turned off with `dependencyAdvisor.recommendations.checkPackageHealth`.
- A list of what was searched, what was considered but not recommended, warnings, and how long each step took.
- Slow lookups are retried, and a search that is still stuck shortly after the others have finished is skipped and reported instead of holding everything up.

### Adding a recommended dependency

Dependency Advisor never edits your project files. Copy the snippet from a card and add it yourself.

**Maven.** Paste the `<dependency>` block inside `<dependencies>` in your `pom.xml`. When the version is managed by a parent POM or a BOM, the snippet leaves the version out.

**Gradle with a Kotlin or Groovy build script.** Paste the line inside `dependencies { }` in `build.gradle.kts` or `build.gradle`. The scope becomes a configuration. Compile is `implementation`, runtime is `runtimeOnly`, provided is `compileOnly` and test is `testImplementation`. The version is left out only when a platform that your build declares manages it.

**npm, pnpm and Yarn.** Run the command in the folder of your `package.json`. For npm it is `npm install`, with `--save-dev` for a package that is only needed for development. For pnpm it is `pnpm add`, with `-D` for development and `-w` at the root of a workspace. For Yarn it is `yarn add`, with `-D` for development and `-W` at the root of a workspace.

**Gradle with a version catalog.** When the project has `gradle/libs.versions.toml`, the snippet has two parts. Add the lines under `[versions]` and `[libraries]` in the catalog, then add the line that uses it to your build script. The alias is made from the artifact name, so check that it does not already exist in your catalog.

### Where to use it

- **The side panel.** Open the **Dependency Advisor** view in the Activity Bar. It shows your AI provider status, the project vulnerability check, a question box and the results as cards with a button to copy each one. Asking a question folds the findings of the check away, and clicking their headline opens them again.
- **The command.** Run **Dependency Advisor: Recommend Dependencies** from the Command Palette. Results appear in the Output channel and in a pick list that copies the snippet you choose.

### Setting up an AI provider

Run **Dependency Advisor: Set Up AI Provider**, or press **Set up** in the panel. You choose a provider, a model and, if the provider needs one, an API key. **Test connection** checks that it works.

| Provider | Notes |
| --- | --- |
| OpenAI | Uses the OpenAI API with your own API key. |
| Anthropic | Uses the Anthropic API with your own API key to run Claude models. |
| OpenAI-compatible server | Any server that follows the OpenAI API, such as Ollama, LM Studio or OpenRouter. An API key is optional. A plain `http://` address is only allowed for a server on your own computer. |

Maven analysis only runs after you approve the **Prepare Maven Project Context** prompt, because Maven can execute project plugins. Gradle analysis works the same way with the **Prepare Gradle Project Context** prompt.

## Screenshots

### Dependency Advisor

![The Dependency Advisor side panel](images/dependency-advisor-panel.png)

### Recommended Results

![Recommended result one](images/recommendation-result-1.png)

![Recommended result two](images/recommendation-result-2.png)

## Requirements

- Visual Studio Code 1.145.0 or later.
- Apache Maven installed, or a Maven Wrapper in the project, for effective POM, dependency tree and JAR analysis.
- A JDK for Maven to run, and the project's dependencies available in your local Maven repository or downloadable.
- For Gradle projects, a Gradle Wrapper (`gradlew`) in the project or an installed Gradle, and a JDK that your Gradle version supports (Gradle 7.4 or newer). A project that uses a Java toolchain needs that JDK installed.
- An internet connection for searches and checks.
- For AI assisted recommendations, an OpenAI or Anthropic API key, or an OpenAI-compatible server such as Ollama or LM Studio.

Basic POM parsing and Maven Central searches do not require running Maven locally.

## Commands and settings

| Command | What it does |
| --- | --- |
| **Dependency Advisor: Check Dependency Licenses** | Lists dependency licenses that need a look. |
| **Dependency Advisor: Export SBOM** | Saves the dependencies of a project as a CycloneDX file. |
| **Dependency Advisor: Show Ignored Vulnerabilities** | Brings back vulnerabilities you ignored in this workspace. |
| **Dependency Advisor: Inspect Current Project** | Inspects the Maven, Gradle and npm projects in the open workspace. |
| **Dependency Advisor: Search Maven Central** | Searches Maven Central for artifacts and published versions. |
| **Dependency Advisor: Clear JAR Inspection Cache** | Deletes the stored JAR inspection results. |
| **Dependency Advisor: Show Panel** | Opens the side panel. |
| **Dependency Advisor: Recommend Dependencies** | Recommends dependencies for a request written in plain words. |
| **Dependency Advisor: Set Up AI Provider** | Chooses the provider and model and stores the API key. |
| **Dependency Advisor: Test AI Connection** | Checks that the configured provider answers. |
| **Dependency Advisor: Remove AI API Key** | Deletes the stored API key. |
| **Dependency Advisor: Open AI Settings** | Opens the AI settings, including the automatic vulnerability check. |

| Setting | Default | Description |
| --- | --- | --- |
| `dependencyAdvisor.showInspectionOutput` | `false` | Show the Output channel automatically after an inspection. |
| `dependencyAdvisor.excludedFolders` | `[]` | Folders whose projects are not inspected. See [Leaving folders out](#leaving-folders-out). |
| `dependencyAdvisor.maven.path` | empty | Full path to a Maven program to use instead of the wrapper or `PATH`. |
| `dependencyAdvisor.maven.arguments` | `[]` | Extra arguments for every Maven run, such as a profile or a company settings file. |
| `dependencyAdvisor.gradle.path` | empty | Full path to a Gradle program to use instead of the wrapper or `PATH`. |
| `dependencyAdvisor.ai.checkVulnerabilitiesAutomatically` | `true` | Check for known vulnerabilities by itself after you agreed once. No AI model is involved. |
| `dependencyAdvisor.ai.provider` | `openai` | `openai`, `anthropic` or `openai-compatible`. |
| `dependencyAdvisor.ai.model` | empty | The model name, exactly as your provider lists it. |
| `dependencyAdvisor.ai.baseUrl` | empty | Address of an OpenAI-compatible server, for example `http://localhost:11434/v1`. |
| `dependencyAdvisor.ai.reasoningEffort` | empty | Optional reasoning effort such as `low` or `high`. Leave empty to use the model default. Not used with Anthropic. |
| `dependencyAdvisor.ai.maxDependenciesInSummary` | `80` | The most direct dependencies shared with the model, from 0 to 500. |
| `dependencyAdvisor.recommendations.checkPackageHealth` | `true` | Look up the license and project health of recommended versions on deps.dev. |
| `dependencyAdvisor.recommendations.checkJavaCompatibility` | `true` | Download the JARs of recommended versions to check them against the Java version of the project. |

The AI settings are only read from your user settings, so a project cannot change where your requests go.

## How a project inspection works

1. Find the `pom.xml` files and parse them.
2. Detect Maven and ask for permission to run it.
3. Generate the Effective POM and read the Java compiler configuration.
4. Generate the dependency tree and the resolved runtime classpath (`dependency:list` with `-DincludeScope=runtime`).
5. Inspect the resolved JARs and compare their bytecode with the project's Java target.
6. Keep the results as project context, which the Maven Central search uses to show whether an artifact is already in the project.

If Maven is unavailable or you decline, the extension falls back to the information in the original POM.

Gradle projects are read after the Maven projects.

1. Find the `settings.gradle` and `settings.gradle.kts` files and ask for permission to run Gradle.
2. Find the Gradle Wrapper from the project folder up to the workspace folder, or else an installed Gradle.
3. Run `gradlew` with a read only script that writes the resolved dependency graph as JSON to a temporary folder.
4. Check the report, build the project context from it and remove the temporary folder.

If Gradle fails, the Output channel shows the reason Gradle gave, for example a Java toolchain that is not installed. The JARs of the compile, runtime and test classpaths are then compared with the Java version of each module, in the same way as for Maven.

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

## Privacy and security

- **Your API key** is stored only in VS Code's encrypted secret storage. It is never written to settings, logs or the Output channel.
- **What the model sees** is your request and a short summary of the project, which is its coordinates or name, Java target for Java projects and direct dependencies with versions and scopes. Transitive dependencies are only counted. No file paths and no source code are sent. The summary size is shown with every request and can be limited with `maxDependenciesInSummary`.
- **No middleman.** Requests go straight from your computer to the provider you chose. You are told where before the first request to each host.
- **Settings cannot be hijacked.** AI settings use application scope, so a cloned project's `.vscode/settings.json` cannot redirect your key.
- **Network hardening.** Plain `http://` is only allowed for loopback servers. Redirects are refused, replies are size limited, requests time out and provider errors are scrubbed so a key is never echoed.
- **Untrusted text.** Names and versions from the network are validated before they reach a prompt, and the panel shows everything as plain text under a strict content security policy.
- **Vulnerability checks** send only the group, name and version of the dependencies you check to `api.osv.dev`, after you agree once. After that the check also runs by itself, including for npm, pnpm and Yarn projects in an untrusted workspace, unless you turn it off. No AI model is involved.
- **npm release lookups** send only the names of vulnerable npm packages to `registry.npmjs.org`, after you agree once. No AI model is involved.
- **npm recommendations** send the search words and package names that the model chose to `registry.npmjs.org`, after you agree once. Nothing else about your project is sent to it.
- **Package health lookups** send only the group, name and version of each recommended library to `api.deps.dev`, after you agree once. No AI model is involved.
- **License checks** for Maven and Gradle send only the group, name and version of the project's dependencies to `api.deps.dev`, after you agree once. When a license is not recognised there, the library's POM is downloaded from Maven Central. No AI model is involved. License checks for npm, pnpm and Yarn read local files and send nothing.
- **Java compatibility checks** download JARs from Maven Central, up to 40 MB each. Nothing about your project is sent.
- **Maven and Gradle are never run without your approval.**

## Project structure

```text
src/
  extension.ts                      Activation, commands, build file watching, inspection scheduling
  commands/                         Maven Central search and Recommend Dependencies commands
  ai/                               Provider abstraction, OpenAI and Anthropic clients, key storage, consent, project summary
  compatibility/                    Java compatibility of recommended versions, JAR download and cache
  health/                           deps.dev lookups for license and project health, cache and wording
  security/                         OSV vulnerability checks, cache and wording
  license/                          License report and levels
  sbom/                             CycloneDX export
  recommend/                        Plan, retrieve, facts and rank pipeline, prompts, conversation memory
  panel/                            Side panel logic and the thin VS Code adapter
  project/                          Build tool neutral project context, lookup, store and build tool choice
  gradle/                           Gradle wrapper, init script, report parsing and project context
  npm/                              Reading package.json and lockfiles, with no commands run, and the npm registry
  process/                          Running a command with timeouts, shared by Maven and Gradle
  maven/
    parser.ts                       POM parsing
    maven-environment.ts            Maven Wrapper / installed Maven detection
    maven-runner.ts                 Running Maven with timeouts and error details
    effective-pom.ts                Effective POM generation
    dependency-tree.ts              Dependency tree generation and parsing
    dependency-classpath.ts         Resolved runtime classpath
    maven-project-context.ts        Maven project context and Java configuration
    maven-project-adapter.ts        Turns a Maven project context into the neutral one
    maven-project-inspector.ts      The inspection workflow and its Output
    maven-dependency-jar-inspector.ts   Inspects many JARs with limited concurrency
    jar-inspector.ts                Scans a JAR into an index and summarizes it per target
    buffer-zip-reader.ts            In-memory ZIP reader used by the JAR inspector
    jar-index-cache.ts              On-disk cache of JAR indexes
    maven-central-*.ts              Maven Central client and services
  models/                           Shared types
  test/unit/                        Unit tests
media/                              Side panel page, styles and icons
images/                             Banner and screenshots used by this README
.github/workflows/                  Continuous integration
```

## Planned work

Dependency Advisor is being developed incrementally. Future improvements include:

- Included builds and Android modules.
- More AI providers, such as GitHub Copilot through the VS Code language model API.
- Support for development environments beyond VS Code.

These are planned capabilities and are not currently implemented.

## Development

To run the extension from source you need Node.js and npm.

```bash
git clone https://github.com/Nick-dev-0/dependency-advisor-vscode.git
cd dependency-advisor-vscode
npm install
code .
```

Press `Ctrl + F5` to launch the Extension Development Host without the debugger. Plain `F5` also works, but an attached debugger slows inspections down and can make AI requests appear to hang.

This project is developed incrementally, with an emphasis on understanding dependency management, keeping the analysis reliable and building features that help developers make informed dependency decisions. Changes are made in small commits that can be measured and reverted separately.

Suggestions, feedback and bug reports are welcome through the repository's GitHub Issues.

Repository: [Nick-dev-0/dependency-advisor-vscode](https://github.com/Nick-dev-0/dependency-advisor-vscode)

### Testing

```bash
npm test
```

This compiles the project, runs ESLint and runs the unit tests. The same command runs on Ubuntu and Windows for every pull request through GitHub Actions. To run the VS Code integration tests:

```bash
npm run test:extension
```

To run the Gradle integration tests, which use a real Gradle against small projects with a local dependency folder and need no network, set `DEPENDENCY_ADVISOR_GRADLE` to the path of a `gradle` executable first. Without it the tests are skipped. In GitHub Actions they run on Gradle 7.6, 8.14 and 9.4, and on Windows.

```bash
DEPENDENCY_ADVISOR_GRADLE=/path/to/gradle npm run test:gradle
```

Other development commands:

```bash
npm run compile
npm run lint
npm run watch
```

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0**.

Use, modification and distribution are permitted only for purposes allowed by the license. Commercial use requires separate permission from the copyright holder.

See [LICENSE](LICENSE.md) for the full license terms.

Commercial licensing inquiries can be directed to [Nick-dev-0](https://github.com/Nick-dev-0).
