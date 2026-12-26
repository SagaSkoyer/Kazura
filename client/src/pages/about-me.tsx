import { InfoHover } from '@/components/info-hover';
import { StaticPage } from '@/components/static-page';
import { DISCORD_URL } from '@/lib/links';

export default function AboutMePage() {
  return (
    <StaticPage>
      <div className="space-y-5 leading-relaxed">
        <p>
          If you're here, you're interested in why I am making these tools (or how I intend to make
          money from you). In short, I was disappointed by the various low-quality, often buggy,
          applications being made to take advantage of language learners for financial gain.
        </p>
        <p>
          So I wanted to make something different. An all-in-one language learning toolbox that would
          be free to use and open source for community contribution.
        </p>
        <p>
          The only paid features are fully optional ones that cost money to{' '}
          <span className="whitespace-nowrap">
            provide
            <InfoHover
              label="Current paid features"
              className="-mr-1.5 text-muted-foreground hover:text-foreground"
            >
              Currently: API-based sentence parsing &amp; word tokenization, TTS audio generation,
              and hosting/syncing learner's materials across devices
            </InfoHover>
          </span>{' '}
          to offset hosting costs, and where possible, locally ran or free alternatives are provided.
        </p>
        <p>
          If you have any questions, feel free to contact me on{' '}
          <a href={DISCORD_URL} target="_blank" rel="noopener noreferrer" className="underline">
            Discord
          </a>
          .
        </p>
        <p>
          Good luck with your studies,
          <br />
          -Saga
        </p>
      </div>
    </StaticPage>
  );
}
