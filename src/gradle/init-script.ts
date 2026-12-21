// The init script Gradle runs next to the project. It is passed with -I, so no project file is changed.
// It must not contain backticks, backslashes or dollar braces, because it is kept in a raw template string.
export const GRADLE_INIT_SCRIPT = String.raw`import groovy.json.JsonOutput
import org.gradle.api.artifacts.component.ModuleComponentIdentifier
import org.gradle.api.artifacts.result.ResolvedDependencyResult
import org.gradle.api.artifacts.result.UnresolvedDependencyResult
import org.gradle.api.attributes.Category

// Dependency Advisor reads the dependency graph Gradle resolved and writes it as JSON.
// It only reads. It does not change the build or any project file.
gradle.rootProject { root ->
    root.tasks.register('dependencyAdvisorReport') {
        group = 'help'
        description = 'Writes the resolved dependencies of the root project as JSON for Dependency Advisor.'
        def self = delegate

        // Older Gradle versions do not have this method. They do not need it either.
        if (self.metaClass.respondsTo(self, 'notCompatibleWithConfigurationCache', String)) {
            notCompatibleWithConfigurationCache('Dependency Advisor reads the resolved graph while the task runs.')
        }


        doLast {
            def outputPath = root.findProperty('dependencyAdvisorOutput')

            if (outputPath == null) {
                throw new GradleException('The dependencyAdvisorOutput property is missing.')
            }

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

            def unresolved = []

            def walk
            walk = { ResolvedDependencyResult edge, Set expanded ->
                def selected = edge.selected

                if (!(selected.id instanceof ModuleComponentIdentifier)) {
                    return null
                }

                def module = selected.moduleVersion
                def node = [group: module.group, name: module.name, version: module.version]

                if (isPlatformVariant(edge.resolvedVariant)) {
                    node.platform = true
                    node.constraints = selected.dependencies
                        .findAll { it.constraint && it instanceof ResolvedDependencyResult && it.selected.id instanceof ModuleComponentIdentifier }
                        .collect { [group: it.selected.moduleVersion.group, name: it.selected.moduleVersion.name, version: it.selected.moduleVersion.version] }
                    return node
                }

                def key = module.group + ':' + module.name + ':' + module.version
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
                def configuration = root.configurations.findByName(name)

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

            def declaredConfigurations = ['api', 'implementation', 'compileOnly', 'runtimeOnly', 'testImplementation', 'testCompileOnly', 'testRuntimeOnly']
            def declared = []

            declaredConfigurations.each { name ->
                def configuration = root.configurations.findByName(name)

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
            def javaExtension = root.extensions.findByName('java')

            // A problem while reading the Java settings must not lose the dependencies, so the whole block is guarded.
            try {
                java.gradleJdk = org.gradle.api.JavaVersion.current().majorVersion.toInteger()

                if (javaExtension != null) {
                    def compileJava = root.tasks.findByName('compileJava')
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

            def report = [
                schema         : 1,
                gradleVersion  : gradle.gradleVersion,
                project        : [group: root.group?.toString() ?: '', name: root.name, version: root.version?.toString() ?: ''],
                javaProject    : root.plugins.hasPlugin('java') || root.plugins.hasPlugin('java-library'),
                subprojectCount: root.subprojects.size(),
                java           : java,
                declared       : declared,
                graphs         : [
                    compileClasspath    : readGraph('compileClasspath'),
                    runtimeClasspath    : readGraph('runtimeClasspath'),
                    testRuntimeClasspath: readGraph('testRuntimeClasspath')
                ],
                unresolved     : unresolved.unique().take(50)
            ]

            new File(outputPath.toString()).setText(JsonOutput.toJson(report), 'UTF-8')
        }
    }
}
`;

export const GRADLE_REPORT_TASK = 'dependencyAdvisorReport';
export const GRADLE_OUTPUT_PROPERTY = 'dependencyAdvisorOutput';
