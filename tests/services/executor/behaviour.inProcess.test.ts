import { runBehaviourSuite } from './behaviour'

// The executor called in this process, as p9m-executor's own server and the tests call it
runBehaviourSuite('in process', async host => ({ exec: host.executor(), close: async () => {} }))
