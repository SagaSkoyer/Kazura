import signatureBlack from '@assets/signature-black.png';
import signatureWhite from '@assets/signature-white.png';
import { StaticPage } from '@/components/static-page';
import { DISCORD_URL } from '@/lib/links';

export default function AboutMePage() {
  return (
    <StaticPage>
      <div className="space-y-5 leading-relaxed">
        <p>
          If you're here, you're interested in why I am making these tools. In short: I was
          disappointed by the available (usually buggy &amp; low-effort) software being made to take
          advantage of language learners for financial gain.
        </p>
        <p>
          So I wanted to make something different. An all-in-one language learning toolbox that is
          free to use and open source for community contribution.
        </p>
        <p>
          If you have any questions, feel free to contact me on{' '}
          <a href={DISCORD_URL} target="_blank" rel="noopener noreferrer" className="underline">
            Discord
          </a>
          .
        </p>
        <p>
          Good luck &amp; have fun,
        </p>
        <img
          src={signatureWhite}
          alt="Saga's signature"
          className="h-auto w-[72px] [.color-scheme-contrast_&]:hidden"
        />
        <img
          src={signatureBlack}
          alt="Saga's signature"
          className="hidden h-auto w-[72px] [.color-scheme-contrast_&]:block"
        />
      </div>
    </StaticPage>
  );
}
