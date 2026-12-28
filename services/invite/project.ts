import { tarFiles } from '../tar'

/**
 * What connects a project's folder to a sandbox where nobody gets in without a certificate (login/invites.ts).
 * short: the sandbox's name in its addresses. docker: where its Docker answers, with the port; null: it runs none
 */
export interface ProjectAccess { sandbox: string; short: string; name: string; url: string; registry: string; docker: string | null; token: string; pem: string }

const GUIDE = 'https://csakaszamok.github.io/p9m/latest/agent-guide/index.md'

const dockerSection = (short: string, docker: string) => {
  const context = `p9m-${short}`
  return `## Docker in the sandbox

\`client.pem\` opens the sandbox's own Docker too, without any other key. Only the \`docker\` command line is needed on this
machine. Once, in your project's folder (the one this .p9m folder is in), on macOS or Linux:

    docker context create ${context} --docker "host=tcp://${docker},cert=$PWD/.p9m/client.pem,key=$PWD/.p9m/client.pem"

or in Windows PowerShell:

    docker context create ${context} --docker "host=tcp://${docker},cert=$PWD\\.p9m\\client.pem,key=$PWD\\.p9m\\client.pem"

Then \`docker --context ${context} compose up -d --build\` builds and runs in the sandbox. Publish app ports on all interfaces
(\`8080:8080\`) and let the app listen on 0.0.0.0: that gives it an address; a port published on 127.0.0.1 stays private.
A Docker connection does not wake the sandbox: wake it first (\`-X POST … "$P9M_URL/sandboxes/$P9M_SANDBOX/start"\`). The
context keeps its own copy of the certificate: with a new \`client.pem\`, or when one of that name is there from before,
\`docker context rm -f ${context}\` first.

`
}

const readme = ({ sandbox, short, name, registry, docker }: ProjectAccess) => `# Purgatorium access: sandbox ${sandbox}

This folder lets a coding agent (Claude Code, Codex…) or you use this sandbox. Keep it in your project's folder, named
\`.p9m\`. **It is a secret** (a token and a private key): its own \`.gitignore\` keeps it out of git; do not share it. Add
\`.p9m\` to your \`.dockerignore\`, so that a build (\`COPY . .\`) never copies it into an image.

This server lets nobody in without a client certificate. \`client.pem\` is one for this sandbox alone, and works for a
year; the token in \`p9m.env\` works for 90 days. Every call needs both:

    . ./.p9m/p9m.env
    curl --cert ./.p9m/client.pem -H "Authorization: Bearer $P9M_TOKEN" "$P9M_URL/sandboxes/$P9M_SANDBOX"

On Windows neither the curl.exe of Windows nor Git Bash's can use \`client.pem\` (\`curl --version\` says Schannel). Use the
curl of WSL, or a few lines of a program: in Python \`ssl.create_default_context()\` and its \`load_cert_chain('.p9m/client.pem')\`,
in Node \`https.request\` with the file's text as both \`cert\` and \`key\`.

- What an agent can do with them: ${GUIDE}
- The registry (${registry}) asks for the certificate too: https://csakaszamok.github.io/p9m/latest/web-ui/#programs

${docker ? dockerSection(short, docker) : ''}## When it stops working, or leaks

In Purgatorium: Access tokens → revoke the token "${name}", and Settings → mTLS certificates → revoke the certificate of
the same name. Then the sandbox → Let your agent deploy… → Connect a project gives a new folder.
`

/** The .p9m folder, as a tar */
export function projectTar(a: ProjectAccess): Buffer {
  return tarFiles([
    { name: '.p9m/.gitignore', data: '*\n' },
    { name: '.p9m/p9m.env', mode: 0o600, data: [
      '# Purgatorium sandbox access for a coding agent. A secret: keep this folder out of git.',
      `P9M_URL=${a.url}`, `P9M_TOKEN=${a.token}`, `P9M_SANDBOX=${a.sandbox}`, ...(a.docker ? [`P9M_DOCKER_HOST=tcp://${a.docker}`] : []), `P9M_REGISTRY=${a.registry}`, `P9M_AGENT_GUIDE=${GUIDE}`, '',
    ].join('\n') },
    { name: '.p9m/client.pem', mode: 0o600, data: a.pem },
    { name: '.p9m/README.md', data: readme(a) },
  ])
}
