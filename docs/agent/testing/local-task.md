# Testing: a local cycle's prompts after a compaction

[← testing index](../testing-edges-and-pages.md)

Read before adding or editing tests of `piTask.ts`.

`piTask.test.ts` pins what a run is given back after Pi compacts it, and every failure is silent: a run that lost a rule goes on working, and only its diff says which one. `promptsOf` is asserted to take the recorded prompts once each and in order, to fall back to the user messages of a session begun before the record, and never to read anything after the record has started from a user message. `taskText` is asserted on prompts word for word, the first and the newest kept when they do not all fit, and a cut that has to be announced. The handlers are driven through the shipped source, the gate's arrangement: a prompt an extension put in is not recorded, a request before a compaction is left alone, and the summary is changed in place with the same message list, since a new list or a message of its own is what made the next compaction split. Prompts after the compaction change nothing, because the summary would move the prefix the server has cached. That the extension is in the argv is in `orchestrator.test.ts`, and that it is written with no gate and no board is in `piCycle.test.ts`.
