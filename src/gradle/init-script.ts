// The init script Gradle runs next to the project. It is passed with -I, so no project file is changed.
// It must not contain backticks, backslashes or dollar braces, because it is kept in a raw template string.
export const GRADLE_INIT_SCRIPT = String.raw`import groovy.json.JsonOutput
import org.gradle.api.artifacts.component.ModuleComponentIdentifier
import org.gradle.api.artifacts.component.ProjectComponentIdentifier
import org.gradle.api.artifacts.result.ResolvedDependencyResult
import org.gradle.api.artifacts.result.UnresolvedDependencyResult
import org.gradle.api.attributes.Category

// Dependency Advisor reads the dependency graph Gradle resolved and writes it as JSON.
// It only reads. It does not change the build or any project file.
gradle.rootProject { root ->
    def results = java.util.Collections.synchronizedList([])

    def messageOf = { Throwable error ->
        Throwable cause = error
        while (cause.cause != null && cause.cause != cause) {
            cause = cause.cause
        }
        String text = (cause.message ?: error.message ?: error.class.name).toString()
        return text.readLines().first().take(300)
    }

    // Older Gradle versions hand out the category as plain text, so it is read by its name and not by its type.
    def categoryName = { attributes ->
        if (attributes == null) {
            return null
        }

        def key = attributes.keySet().find { it.name == 'org.gradle.category' }
        def value = key == null ? null : attributes.getAttribute(key)

        return value == null ? null : (value instanceof org.gradle.api.Named ? value.name : value.toString())
    }

    def isPlatformCategory = { String category ->
        return category == Category.REGULAR_PLATFORM || category == Category.ENFORCED_PLATFORM
    }

    def isPlatformVariant = { variant ->
        return isPlatformCategory(categoryName(variant?.attributes))
    }

    // Reads one project. It runs inside the task of that project, so the project resolves its own configurations.
    def readModule = { org.gradle.api.Project module ->
        def unresolved = []

        def walk
        walk = { ResolvedDependencyResult edge, Set expanded ->
            def selected = edge.selected

            // Another module of the build stays in the tree, because what it brings in is shipped with this one.
            def ownModule = selected.id instanceof ProjectComponentIdentifier

            if (!ownModule && !(selected.id instanceof ModuleComponentIdentifier)) {
                return null
            }

            def coordinate = selected.moduleVersion
            def node = [group: coordinate.group, name: coordinate.name, version: coordinate.version]

            if (ownModule) {
                node.module = true
            }

            if (isPlatformVariant(edge.resolvedVariant)) {
                node.platform = true
                node.constraints = selected.dependencies
                    .findAll { it.constraint && it instanceof ResolvedDependencyResult && it.selected.id instanceof ModuleComponentIdentifier }
                    .collect { [group: it.selected.moduleVersion.group, name: it.selected.moduleVersion.name, version: it.selected.moduleVersion.version] }
                return node
            }

            def key = coordinate.group + ':' + coordinate.name + ':' + coordinate.version
            def edges = selected.dependencies.findAll { !it.constraint }

            if (edges.any { it instanceof ResolvedDependencyResult }) {
                if (expanded.contains(key)) {
                    node.repeated = true
                } else {
                    expanded.add(key)
                    def children = edges.findAll { it instanceof ResolvedDependencyResult }
                        .collect { walk(it, expanded) }
                        .findAll { it != null }

                    if (!children.isEmpty()) {
                        node.children = children
                    }
                }
            }

            edges.findAll { it instanceof UnresolvedDependencyResult }.each { unresolved.add(it.requested.displayName) }

            return node
        }

        def readGraph = { String name ->
            def configuration = module.configurations.findByName(name)

            if (configuration == null || !configuration.canBeResolved) {
                return [available: false]
            }

            try {
                def result = configuration.incoming.resolutionResult
                def rootComponent = result.hasProperty('rootComponent') ? result.rootComponent.get() : result.root
                def expanded = new HashSet()
                def children = rootComponent.dependencies
                    .findAll { !it.constraint && it instanceof ResolvedDependencyResult }
                    .collect { walk(it, expanded) }
                    .findAll { it != null }
                rootComponent.dependencies
                    .findAll { !it.constraint && it instanceof UnresolvedDependencyResult }
                    .each { unresolved.add(it.requested.displayName) }

                return [available: true, children: children]
            } catch (Throwable error) {
                return [available: true, error: messageOf(error)]
            }
        }

        // Where the JARs of the classpaths are, so their Java version can be checked. The main classpaths
        // are read first, so a JAR only counts as a test one when the main code does not have it.
        // Other modules of the build are not asked for, because that would build them.
        def artifacts = [:]

        ['compileClasspath', 'runtimeClasspath', 'testCompileClasspath', 'testRuntimeClasspath'].each { name ->
            def configuration = module.configurations.findByName(name)

            if (configuration == null || !configuration.canBeResolved) {
                return
            }

            try {
                def view = configuration.incoming.artifactView { spec ->
                    spec.lenient(true)
                    spec.componentFilter { id -> id instanceof ModuleComponentIdentifier }
                }

                view.artifacts.artifacts.each { artifact ->
                    def id = artifact.id.componentIdentifier

                    if (id instanceof ModuleComponentIdentifier && artifact.file.name.endsWith('.jar')) {
                        def path = artifact.file.absolutePath

                        if (!artifacts.containsKey(path)) {
                            artifacts[path] = [group: id.group, name: id.module, version: id.version, file: path, testOnly: name.startsWith('test')]
                        }
                    }
                }
            } catch (Throwable ignored) {
                // Without the files the dependencies are still reported.
            }
        }

        def declaredConfigurations = ['api', 'implementation', 'compileOnly', 'runtimeOnly', 'testImplementation', 'testCompileOnly', 'testRuntimeOnly']
        def declared = []

        declaredConfigurations.each { name ->
            def configuration = module.configurations.findByName(name)

            if (configuration != null) {
                configuration.dependencies.each { dependency ->
                    if (dependency instanceof org.gradle.api.artifacts.ExternalModuleDependency && dependency.group != null) {
                        def constraint = dependency.versionConstraint
                        def version = [constraint.strictVersion, constraint.requiredVersion, constraint.preferredVersion].find { it }
                        def entry = [configuration: name, group: dependency.group, name: dependency.name]

                        if (version != null) {
                            entry.version = version
                        }

                        if (isPlatformCategory(categoryName(dependency.attributes))) {
                            entry.platform = true
                        }

                        declared.add(entry)
                    }
                }
            }
        }

        def java = [:]
        def javaExtension = module.extensions.findByName('java')

        // A problem while reading the Java settings must not lose the dependencies, so the whole block is guarded.
        try {
            java.gradleJdk = org.gradle.api.JavaVersion.current().majorVersion.toInteger()

            if (javaExtension != null) {
                def compileJava = module.tasks.findByName('compileJava')
                def release = compileJava?.options?.release?.getOrNull()
                def toolchain = javaExtension.toolchain.languageVersion.getOrNull()

                if (release != null) {
                    java.release = release.intValue()
                }

                if (toolchain != null) {
                    java.toolchain = toolchain.asInt()
                } else {
                    java.sourceCompatibility = javaExtension.sourceCompatibility.toString()
                    java.targetCompatibility = javaExtension.targetCompatibility.toString()
                }
            }
        } catch (Throwable ignored) {
            // The Java version stays unknown.
        }

        def entry = [
            path       : module.path,
            directory  : module.projectDir.absolutePath,
            project    : [group: module.group?.toString() ?: '', name: module.name, version: module.version?.toString() ?: ''],
            javaProject: module.plugins.hasPlugin('java') || module.plugins.hasPlugin('java-library'),
            java       : java,
            declared   : declared,
            graphs     : [
                compileClasspath    : readGraph('compileClasspath'),
                runtimeClasspath    : readGraph('runtimeClasspath'),
                testCompileClasspath: readGraph('testCompileClasspath'),
                testRuntimeClasspath: readGraph('testRuntimeClasspath')
            ],
            unresolved : unresolved.unique().take(50),
            artifacts  : artifacts.values().take(2000).toList()
        ]

        if (module.buildFile != null && module.buildFile.exists()) {
            entry.buildFile = module.buildFile.absolutePath
        }

        return entry
    }

    root.allprojects { module ->
        module.tasks.register('dependencyAdvisorModule') {
            group = 'help'
            description = 'Reads the resolved dependencies of this project for Dependency Advisor.'
            def self = delegate

            // Older Gradle versions do not have this method. They do not need it either.
            if (self.metaClass.respondsTo(self, 'notCompatibleWithConfigurationCache', String)) {
                notCompatibleWithConfigurationCache('Dependency Advisor reads the resolved graph while the task runs.')
            }

            doLast {
                try {
                    results.add(readModule(module))
                } catch (Throwable error) {
                    // One project that cannot be read must not lose the others.
                    results.add([path: module.path, directory: module.projectDir.absolutePath, error: messageOf(error)])
                }
            }
        }
    }

    root.tasks.register('dependencyAdvisorReport') {
        group = 'help'
        description = 'Writes the resolved dependencies of every project of the build as JSON for Dependency Advisor.'
        def self = delegate

        if (self.metaClass.respondsTo(self, 'notCompatibleWithConfigurationCache', String)) {
            notCompatibleWithConfigurationCache('Dependency Advisor reads the resolved graph while the task runs.')
        }

        dependsOn { root.allprojects.collect { it.tasks.named('dependencyAdvisorModule') } }

        doLast {
            def outputPath = root.findProperty('dependencyAdvisorOutput')

            if (outputPath == null) {
                throw new GradleException('The dependencyAdvisorOutput property is missing.')
            }

            // The entries of the version catalog, so an entry that exists is not written a second time.
            def catalog = []

            try {
                def libs = root.extensions.findByName('versionCatalogs')?.find('libs')

                if (libs != null && libs.isPresent()) {
                    libs.get().libraryAliases.take(500).each { alias ->
                        libs.get().findLibrary(alias).ifPresent { provider ->
                            def library = provider.get()
                            def constraint = library.versionConstraint
                            def version = [constraint.strictVersion, constraint.requiredVersion, constraint.preferredVersion].find { it }
                            def entry = [alias: alias, group: library.module.group, name: library.module.name]

                            if (version != null) {
                                entry.version = version
                            }

                            catalog.add(entry)
                        }
                    }
                }
            } catch (Throwable ignored) {
                // Without the entries, a new one is suggested.
                catalog.clear()
            }

            def modules = results.toList().sort { it.path }

            // The JAR paths of a very large build are cut off so the report stays within its size limit.
            def remaining = 30000

            modules.each { entry ->
                entry.artifacts = entry.artifacts.take(Math.max(remaining, 0))
                remaining -= entry.artifacts.size()
            }

            def report = [
                catalog      : catalog,
                schema       : 2,
                gradleVersion: gradle.gradleVersion,
                rootDirectory: root.projectDir.absolutePath,
                modules      : modules
            ]

            new File(outputPath.toString()).setText(JsonOutput.toJson(report), 'UTF-8')
        }
    }
}
`;

export const GRADLE_REPORT_TASK = 'dependencyAdvisorReport';
export const GRADLE_OUTPUT_PROPERTY = 'dependencyAdvisorOutput';
