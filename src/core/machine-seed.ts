// The one machine-file call a client makes: the seed before it hands a daemon
// over or drains it (issue #504). The client loads it on demand, and a bundle
// inlines a dynamically imported module with every export it has, so this
// module exports that one function: the bundler then leaves out the file's
// other writers, such as `setMachineBinary`, from each adapter (issue #551).
export { seedFromRunningDaemon } from './machine-config.ts';
