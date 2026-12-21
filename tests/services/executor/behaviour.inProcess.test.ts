import { runBehaviourSuite } from './behaviour'

// The executor in the web's own process (an old compose file, decision 2; and the tests)
runBehaviourSuite('in process', async host => ({ exec: host.executor(), close: async () => {} }))
