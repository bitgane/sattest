import * as vscode from 'vscode';
import { ALL_FILE_GLOBS, findTestsInContent } from './language-configs.js';
import { currentSession, requireSession, type Session } from '../session.js';

/** The session's test controller; throws before `activateTestController`. */
export function getTestController(): vscode.TestController {
  const controller = requireSession().testController;
  if (!controller) {
    throw new Error('Test controller not created');
  }
  return controller;
}

/**
 * Folders never scanned for tests: dependencies, build output and virtualenvs
 * hold thousands of other projects' test files.
 */
const EXCLUDED_DIRS = [
  'node_modules',
  'out',
  'dist',
  'build',
  'target',
  'vendor',
  '.git',
  '.venv',
  'venv',
  '.tox',
  '.vscode-test',
];
export const DISCOVERY_EXCLUDE = `**/{${EXCLUDED_DIRS.join(',')}}/**`;

/** Test files bigger than this are generated or vendored, not hand-written tests. */
const MAX_TEST_FILE_BYTES = 1024 * 1024;

/** Files read at once during the workspace scan. */
const SCAN_CONCURRENCY = 16;

/**
 * True while `controller` is still the current session's. A scan that
 * outlives its session (a reload mid-scan) stops instead of writing to a
 * disposed controller.
 */
function isLive(controller: vscode.TestController): boolean {
  return currentSession()?.testController === controller;
}

/** True for a path inside one of the excluded folders. */
export function isExcludedPath(fsPath: string): boolean {
  const segments = fsPath.split(/[\\/]/);
  return segments.some((s) => EXCLUDED_DIRS.includes(s));
}

/** The files the workspace scan reads, as a selector for documents opened later. */
const TEST_FILE_SELECTOR: vscode.DocumentFilter[] = ALL_FILE_GLOBS.map((pattern) => ({
  scheme: 'file',
  pattern,
}));

/**
 * Replace one file's tests in the tree with the ones `content` declares, or
 * drop the file when it declares none.
 *
 * The file's item is swapped in a single `add` (same id, so it replaces the
 * old one): anything reading the tree mid-update — the CodeLens provider in
 * particular — sees the old tests or the new ones, never an empty tree.
 */
export function updateTestsInFile(
  file: vscode.Uri,
  content: string,
  controller: vscode.TestController = getTestController()
): void {
  if (isExcludedPath(file.fsPath) || content.length > MAX_TEST_FILE_BYTES) {
    return;
  }
  const testMatches = findTestsInContent(content, file.fsPath);
  if (testMatches.length === 0) {
    controller.items.delete(file.fsPath);
    return;
  }

  // Create root test-file item
  const testFile = controller.createTestItem(
    file.fsPath,
    file.fsPath.split('/').pop() || 'Test File',
    file
  );

  for (const tm of testMatches) {
    const testItem = controller.createTestItem(`${file.fsPath}#${tm.name}`, tm.name, file);
    testItem.range = new vscode.Range(tm.lineNumber, 0, tm.lineNumber, tm.lineLength);
    testFile.children.add(testItem);
  }

  controller.items.add(testFile);
}

/** Re-read one file from disk and update its tests. */
async function updateTestsFromDisk(
  file: vscode.Uri,
  controller: vscode.TestController
): Promise<void> {
  try {
    if (isExcludedPath(file.fsPath)) {
      return;
    }
    const bytes = await vscode.workspace.fs.readFile(file);
    if (bytes.byteLength > MAX_TEST_FILE_BYTES) {
      return;
    }
    if (!isLive(controller)) {
      return; // the session ended while the file was being read
    }
    updateTestsInFile(file, new TextDecoder().decode(bytes), controller);
  } catch (err) {
    // Skip files that cannot be read
  }
}

/**
 * Discovers test files across all supported languages and registers them
 * with the test controller.
 *
 * Never clears the tree: each file is added or replaced as it's read, and only
 * files the scan no longer finds are pruned, once it has finished.
 */
export async function registerTests(
  controller: vscode.TestController = getTestController()
): Promise<void> {
  // Fire all glob queries in parallel, then process results
  const fileArrays = await Promise.all(
    ALL_FILE_GLOBS.map((glob) => vscode.workspace.findFiles(glob, DISCOVERY_EXCLUDE))
  );

  // Deduplicate (a file might match multiple globs)
  const uniqueFiles = new Map<string, vscode.Uri>();
  for (const files of fileArrays) {
    for (const file of files) {
      if (!uniqueFiles.has(file.fsPath)) {
        uniqueFiles.set(file.fsPath, file);
      }
    }
  }

  // Bounded, so a large workspace doesn't open thousands of files at once.
  const queue = [...uniqueFiles.values()];
  await Promise.all(
    Array.from({ length: Math.min(SCAN_CONCURRENCY, queue.length) }, async () => {
      for (let file = queue.shift(); file; file = queue.shift()) {
        if (!isLive(controller)) {
          return;
        }
        await updateTestsFromDisk(file, controller);
      }
    })
  );

  if (!isLive(controller)) {
    return;
  }
  const { items } = controller;
  const gone: string[] = [];
  items.forEach((fileItem) => {
    if (!uniqueFiles.has(fileItem.id)) {
      gone.push(fileItem.id);
    }
  });
  gone.forEach((id) => items.delete(id));
}

/**
 * Create the session's test controller and start discovery. The controller,
 * and every listener here, is disposed when the session ends.
 */
export function activateTestController(session: Session): vscode.TestController {
  const controller = session.own(
    vscode.tests.createTestController('bountyTestController', 'Bounty Tests')
  );
  session.testController = controller;
  const fromDisk = (file: vscode.Uri) => updateTestsFromDisk(file, controller);

  void registerTests(controller);

  // After the first scan, keep the tree current one file at a time. Opening a
  // supported file used to rerun the whole scan, clearing the tree first, so
  // the tree (and every CodeLens resolved through it) went empty while every
  // test file in the workspace was re-read.
  session.own(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (vscode.languages.match(TEST_FILE_SELECTOR, doc) > 0) {
        updateTestsInFile(doc.uri, doc.getText(), controller);
      }
    })
  );

  // Created, saved and deleted test files, including changes made outside the
  // editor (a branch switch, a pull).
  for (const glob of ALL_FILE_GLOBS) {
    const watcher = session.own(vscode.workspace.createFileSystemWatcher(glob));
    session.own(watcher.onDidCreate(fromDisk));
    session.own(watcher.onDidChange(fromDisk));
    session.own(watcher.onDidDelete((file) => controller.items.delete(file.fsPath)));
  }
  return controller;
}
