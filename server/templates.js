// Task templates: standard instructions prepended to a brief, with sensible defaults.
'use strict';

module.exports = {
  bugfix: {
    description: 'Find and fix a bug; add or update a test that fails before the fix.',
    effort: 'medium',
    sandbox: 'workspace-write',
    text:
      'Task type: BUG FIX. First reproduce or locate the bug and explain the root cause. Make the smallest correct fix. ' +
      'Add or update a test that fails without the fix and passes with it, then run the relevant tests.',
  },
  feature: {
    description: 'Implement a feature to a spec, with tests.',
    effort: 'medium',
    sandbox: 'workspace-write',
    text:
      'Task type: FEATURE. Follow the existing code style and structure. Implement exactly what is asked, no extra scope. ' +
      'Add tests for the new behaviour and run the test suite.',
  },
  tests: {
    description: 'Write tests for existing code without changing its behaviour.',
    effort: 'low',
    sandbox: 'workspace-write',
    text:
      'Task type: TESTS. Add tests for the code named in the task. Do not change production code; if you find a bug, report it instead of fixing it.',
  },
  refactor: {
    description: 'Restructure code without changing behaviour.',
    effort: 'medium',
    sandbox: 'workspace-write',
    text:
      'Task type: REFACTOR. Behaviour must not change. Run the tests before and after and report both results.',
  },
  review: {
    description: 'Read-only code review; reports findings, changes nothing.',
    effort: 'high',
    sandbox: 'read-only',
    text:
      'Task type: REVIEW (read-only). Do not modify files. Report concrete bugs, risks and suggested fixes, each with file:line, most severe first.',
  },
  investigate: {
    description: 'Read-only investigation of a question or failure.',
    effort: 'medium',
    sandbox: 'read-only',
    text:
      'Task type: INVESTIGATION (read-only). Do not modify files. Answer the question with evidence (file:line, command output).',
  },
};
