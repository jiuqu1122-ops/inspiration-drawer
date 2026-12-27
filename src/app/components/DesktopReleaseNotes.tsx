import ReactMarkdown from 'react-markdown';
import { version } from '../../../package.json';
import { releaseNotesFor, releaseVersions } from '../releaseNotes';

const previousVersions = releaseVersions.filter(release => release !== version);

function Notes({ release }: { release: string }) {
  return <div className="[&_li+li]:mt-1 [&_p+p]:mt-2 [&_strong]:font-semibold">
    <ReactMarkdown>{releaseNotesFor(release)}</ReactMarkdown>
  </div>;
}

export function DesktopReleaseNotes({ showHistory = false }: { showHistory?: boolean }) {
  return <>
    {showHistory && <h3 className="font-bold text-stone-800 dark:text-stone-100">v{version}</h3>}
    <Notes release={version} />
    {showHistory && previousVersions.length > 0 && <details className="pt-1">
      <summary className="cursor-pointer font-semibold">历史版本</summary>
      {previousVersions.map(release => <details key={release} className="mt-2 pl-2">
        <summary className="cursor-pointer">v{release}</summary>
        <Notes release={release} />
      </details>)}
    </details>}
  </>;
}
