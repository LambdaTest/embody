import { RunnerError } from "./api.js";
import { EXIT_CREDENTIALS, EXIT_FAILED, EXIT_OK, EXIT_USAGE, HelpPrinted, NAME, UsageError, VERSION } from "./args.js";
import { commands } from "./commands.js";
import { json, table, terminalText } from "./output.js";

const gettingStarted = `Get started:
  1. Sign in: ${NAME} auth login --username NAME --access-key-stdin < FILE
  2. Check the set-up and get the runs-on line for a workflow: ${NAME} setup
  3. Once the workflow runs, find the job with "${NAME} jobs list", then read it with jobs view, jobs logs and jobs metrics
`;

const commandHint = `
"${NAME} COMMAND --help" shows a command's flags.
`;

const footer = `Every command takes --json (JSON on stdout; an error is {"error":{"code","message","next_step"}}) and --api-url URL.
Sign in with "${NAME} auth login", or set LT_USERNAME and LT_ACCESS_KEY, or EMBODY_TOKEN. EMBODY_API_URL names another API.
Exit codes: 0 ok, 1 failed, 2 usage, 3 not signed in.
`;

// Runs one command line and returns the process's exit code. io stands in for the terminal, the environment and the clock.
export async function run(args, io) {
  const inv = {
    io: { version: VERSION, now: () => Date.now(), ...io },
    command: "",
    json: false,
    apiUrl: "",
    out: (text) => inv.io.stdout.write(text),
    err: (text) => inv.io.stderr.write(text),
  };
  try {
    await dispatch(inv, args);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof HelpPrinted) return EXIT_OK;
    return fail(inv, error);
  }
}

const isHelp = (arg) => arg === "--help" || arg === "-h";

async function dispatch(inv, args) {
  if (args.length > 1 && args[0] === "help") args = [...args.slice(1), "--help"];
  if (args.length === 0 || args[0] === "help" || isHelp(args[0])) {
    inv.out(`${NAME} ${inv.io.version}: TestMu Embody's GitHub Actions runners from the command line\n\n${gettingStarted}\n`);
    list(inv, commands);
    inv.out(commandHint + footer);
    return;
  }
  if (args[0] === "--version") args = ["version"];
  if (args[0].startsWith("-")) throw new UsageError(`${args[0]} is not a command: flags go after the command, as in \`${NAME} usage --json\``);
  for (let words = Math.min(2, args.length); words > 0; words--) {
    const name = args.slice(0, words).join(" ");
    const known = commands.find((command) => command.name === name);
    if (known) return known.run(inv, args.slice(words));
  }
  let name = args[0];
  const group = commands.filter((command) => command.name.startsWith(`${name} `));
  if (group.length > 0 && (args.length === 1 || isHelp(args[1]))) {
    list(inv, group);
    inv.out(commandHint);
    return;
  }
  if (args.length > 1 && !isHelp(args[1])) name += ` ${args[1]}`;
  throw new UsageError(`unknown command "${name}"`);
}

function list(inv, listed) {
  inv.out("Commands:\n" + table(listed.map((command) => [`  ${NAME} ${command.name}`, command.about])));
}

function fail(inv, error) {
  let view = { code: "FAILED", message: error.message };
  let exit = EXIT_FAILED;
  if (error instanceof UsageError) {
    view = { code: "USAGE", message: error.message, next_step: `${NAME} ${inv.command}--help` };
    exit = EXIT_USAGE;
  } else if (error instanceof RunnerError) {
    view = { code: error.code, message: error.message };
    if (error.nextStep) view.next_step = error.nextStep;
    if (error.code === "NO_CREDENTIALS" || error.code === "UNAUTHORIZED") exit = EXIT_CREDENTIALS;
  }
  if (inv.json) {
    inv.out(json({ error: view }));
    return exit;
  }
  inv.err(`error: ${view.code}: ${terminalText(view.message)}\n`);
  if (view.next_step) inv.err(`next: ${terminalText(view.next_step)}\n`);
  return exit;
}
