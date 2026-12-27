import { StaticPage } from '@/components/static-page';
import { DISCORD_URL } from '@/lib/links';

export default function AboutMePage() {
  return (
    <StaticPage>
      <div className="space-y-5 leading-relaxed">
        <p>
          If you're here, you're interested in why I am making these tools. In short, I was
          disappointed by the various low-quality, often buggy, applications being made to take
          advantage of language learners for financial gain.
        </p>
        <p>
          So I wanted to make something different. An all-in-one language learning toolbox that would
          be free to use and open source for community contribution.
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
