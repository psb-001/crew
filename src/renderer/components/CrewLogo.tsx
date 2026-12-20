import { useId, type JSX } from 'react';

export type CrewLogoVariant = 'mark' | 'minimal' | 'worktree' | 'prism' | 'terminal';

export interface CrewLogoProps {
  size?: number;
  variant?: CrewLogoVariant;
  className?: string;
  title?: string;
}

export function CrewLogo({
  size = 28,
  variant = 'mark',
  className,
  title = 'Crew',
}: CrewLogoProps): JSX.Element {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const id = (name: string): string => `crew-${variant}-${name}-${uid}`;
  const url = (name: string): string => `url(#${id(name)})`;

  const accessibleProps = title
    ? { role: 'img' as const, 'aria-label': title }
    : { 'aria-hidden': true as const };

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      fill="none"
      className={className}
      style={{ display: 'block', flexShrink: 0 }}
      {...accessibleProps}
    >
      {title ? <title>{title}</title> : null}

      {variant === 'mark' && (
        <>
          <defs>
            <linearGradient id={id('bg')} x1="44" y1="20" x2="468" y2="492" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1D1E25" />
              <stop offset="50%" stopColor="#111217" />
              <stop offset="100%" stopColor="#0B0C10" />
            </linearGradient>
            <radialGradient id={id('rose-ambient')} cx="378" cy="134" r="276" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.12" />
              <stop offset="52%" stopColor="#CC4577" stopOpacity="0.04" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={id('velvet-depth')} cx="128" cy="404" r="248" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#25111B" stopOpacity="0.50" />
              <stop offset="60%" stopColor="#25111B" stopOpacity="0.14" />
              <stop offset="100%" stopColor="#25111B" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={id('sheen')} cx="256" cy="18" r="228" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.065" />
              <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0.015" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('rim')} x1="64" y1="16" x2="448" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.14" />
              <stop offset="38%" stopColor="#E8789B" stopOpacity="0.22" />
              <stop offset="74%" stopColor="#FFFFFF" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.05" />
            </linearGradient>
            <linearGradient id={id('upper-rose')} x1="364" y1="138" x2="114" y2="250" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="46%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <linearGradient id={id('lower-ivory')} x1="114" y1="264" x2="364" y2="372" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#D8D6DF" />
              <stop offset="48%" stopColor="#EAE8F0" />
              <stop offset="100%" stopColor="#F4F3F7" />
            </linearGradient>
            <radialGradient id={id('node-halo')} cx="374" cy="256" r="56" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.24" />
              <stop offset="56%" stopColor="#CC4577" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('node-core')} x1="354" y1="234" x2="394" y2="278" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="52%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <linearGradient id={id('orbit-arc')} x1="324" y1="214" x2="324" y2="298" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" stopOpacity="0.48" />
              <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.20" />
              <stop offset="100%" stopColor="#F4F3F7" stopOpacity="0.44" />
            </linearGradient>
            <clipPath id={id('clip')}>
              <rect x="16" y="16" width="480" height="480" rx="116" />
            </clipPath>
          </defs>

          <g clipPath={url('clip')}>
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('bg')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('velvet-depth')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('rose-ambient')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('sheen')} />
            <circle cx="258" cy="256" r="125" stroke="#FFFFFF" strokeOpacity="0.045" strokeWidth="1.5" />
          </g>
          <rect x="16.75" y="16.75" width="478.5" height="478.5" rx="115.25" stroke={url('rim')} strokeWidth="1.5" />

          <path d="M 324.97 214.86 A 64 64 0 0 0 324.97 297.14" stroke={url('orbit-arc')} strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="324.97" cy="214.86" r="7.5" fill="#F5A6BE" />
          <circle cx="324.97" cy="297.14" r="7.5" fill="#E6E4EC" />

          <path
            d="M 365.90 151.80 A 150 150 0 0 0 108.21 248.00 L 158.32 248.00 A 100 100 0 0 1 329.93 186.53 A 25 25 0 0 0 365.90 151.80 Z"
            fill={url('upper-rose')}
          />
          <path
            d="M 108.21 264.00 A 150 150 0 0 0 365.90 360.20 A 25 25 0 0 0 329.93 325.47 A 100 100 0 0 1 158.32 264.00 Z"
            fill={url('lower-ivory')}
          />

          <circle cx="374" cy="256" r="56" fill={url('node-halo')} />
          <circle cx="374" cy="256" r="34" stroke="#E8789B" strokeOpacity="0.28" strokeWidth="1.5" />
          <circle cx="374" cy="256" r="24" fill={url('node-core')} />
          <circle cx="374" cy="256" r="9.5" fill="#FBE0EA" fillOpacity="0.88" />
        </>
      )}

      {variant === 'minimal' && (
        <>
          <defs>
            <linearGradient id={id('bg')} x1="48" y1="16" x2="464" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1D1E25" />
              <stop offset="52%" stopColor="#111217" />
              <stop offset="100%" stopColor="#0B0C10" />
            </linearGradient>
            <linearGradient id={id('rim')} x1="64" y1="16" x2="448" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.15" />
              <stop offset="48%" stopColor="#FFFFFF" stopOpacity="0.08" />
              <stop offset="100%" stopColor="#E8789B" stopOpacity="0.14" />
            </linearGradient>
            <linearGradient id={id('c')} x1="248" y1="112" x2="248" y2="400" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F4F3F7" />
              <stop offset="62%" stopColor="#EBE9F0" />
              <stop offset="100%" stopColor="#D8D6DF" />
            </linearGradient>
            <linearGradient id={id('chevron')} x1="222" y1="204" x2="312" y2="308" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#D8D6DF" />
              <stop offset="100%" stopColor="#9A9BA6" />
            </linearGradient>
            <radialGradient id={id('dot-halo')} cx="363" cy="256" r="44" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.24" />
              <stop offset="55%" stopColor="#CC4577" stopOpacity="0.05" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('dot')} x1="348" y1="238" x2="378" y2="274" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="52%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <clipPath id={id('clip')}>
              <rect x="16" y="16" width="480" height="480" rx="116" />
            </clipPath>
          </defs>

          <g clipPath={url('clip')}>
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('bg')} />
            <rect x="44" y="44" width="424" height="424" rx="88" stroke="#FFFFFF" strokeOpacity="0.055" strokeWidth="1.5" />
            <line x1="256" y1="44" x2="256" y2="66" stroke="#FFFFFF" strokeOpacity="0.10" strokeWidth="1.5" />
            <line x1="256" y1="446" x2="256" y2="468" stroke="#FFFFFF" strokeOpacity="0.10" strokeWidth="1.5" />
            <line x1="44" y1="256" x2="66" y2="256" stroke="#FFFFFF" strokeOpacity="0.10" strokeWidth="1.5" />
            <line x1="446" y1="256" x2="468" y2="256" stroke="#FFFFFF" strokeOpacity="0.10" strokeWidth="1.5" />
          </g>
          <rect x="16.75" y="16.75" width="478.5" height="478.5" rx="115.25" stroke={url('rim')} strokeWidth="1.5" />

          <path
            d="M 382 112 L 382 160 L 186 160 L 162 184 L 162 328 L 186 352 L 382 352 L 382 400 L 166 400 L 114 348 L 114 164 L 166 112 Z"
            fill={url('c')}
          />
          <path
            d="M 222 204 L 260 204 L 312 256 L 260 308 L 222 308 L 274 256 Z"
            fill={url('chevron')}
          />
          <circle cx="363" cy="256" r="44" fill={url('dot-halo')} />
          <circle cx="363" cy="256" r="19" fill={url('dot')} />
        </>
      )}

      {variant === 'worktree' && (
        <>
          <defs>
            <linearGradient id={id('bg')} x1="48" y1="20" x2="464" y2="492" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1D1E25" />
              <stop offset="52%" stopColor="#111217" />
              <stop offset="100%" stopColor="#0B0C10" />
            </linearGradient>
            <radialGradient id={id('rose-wash')} cx="358" cy="158" r="244" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.12" />
              <stop offset="54%" stopColor="#CC4577" stopOpacity="0.035" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('rim')} x1="48" y1="16" x2="464" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.14" />
              <stop offset="40%" stopColor="#E8789B" stopOpacity="0.22" />
              <stop offset="80%" stopColor="#FFFFFF" stopOpacity="0.08" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.05" />
            </linearGradient>
            <linearGradient id={id('trunk')} x1="120" y1="118" x2="358" y2="394" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F4F3F7" />
              <stop offset="56%" stopColor="#E4E2EB" />
              <stop offset="100%" stopColor="#CCCAD4" />
            </linearGradient>
            <linearGradient id={id('rose-branch')} x1="120" y1="256" x2="358" y2="160" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#CC4577" />
              <stop offset="52%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#F5A6BE" />
            </linearGradient>
            <linearGradient id={id('graphite-branch')} x1="120" y1="256" x2="358" y2="352" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#5B5D6B" />
              <stop offset="58%" stopColor="#8B8D9B" />
              <stop offset="100%" stopColor="#C8C7D2" />
            </linearGradient>
            <radialGradient id={id('merge-halo')} cx="357.27" cy="160.14" r="46" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.26" />
              <stop offset="58%" stopColor="#CC4577" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <clipPath id={id('clip')}>
              <rect x="16" y="16" width="480" height="480" rx="116" />
            </clipPath>
          </defs>

          <g clipPath={url('clip')}>
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('bg')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('rose-wash')} />
            <g stroke="#FFFFFF" strokeOpacity="0.07" strokeWidth="1.5" strokeLinecap="round">
              <line x1="128" y1="118" x2="128" y2="138" />
              <line x1="118" y1="128" x2="138" y2="128" />
              <line x1="384" y1="118" x2="384" y2="138" />
              <line x1="374" y1="128" x2="394" y2="128" />
              <line x1="128" y1="374" x2="128" y2="394" />
              <line x1="118" y1="384" x2="138" y2="384" />
              <line x1="384" y1="374" x2="384" y2="394" />
              <line x1="374" y1="384" x2="394" y2="384" />
              <line x1="258" y1="246" x2="258" y2="266" />
              <line x1="248" y1="256" x2="268" y2="256" />
            </g>
            <g stroke="#FFFFFF" strokeOpacity="0.06" strokeWidth="1.5">
              <line x1="258" y1="36" x2="258" y2="54" />
              <line x1="258" y1="458" x2="258" y2="476" />
              <line x1="36" y1="256" x2="54" y2="256" />
              <line x1="458" y1="256" x2="476" y2="256" />
            </g>
          </g>
          <rect x="16.75" y="16.75" width="478.5" height="478.5" rx="115.25" stroke={url('rim')} strokeWidth="1.5" />

          <circle cx="357.27" cy="160.14" r="46" fill={url('merge-halo')} />

          <path
            d="M 120 256 C 120 314, 178 334, 238 334 C 288 334, 326 336, 357.27 351.86"
            stroke={url('graphite-branch')}
            strokeWidth="14"
            strokeLinecap="round"
          />
          <path
            d="M 120 256 C 120 198, 178 178, 238 178 C 288 178, 326 176, 357.27 160.14"
            stroke={url('rose-branch')}
            strokeWidth="18"
            strokeLinecap="round"
          />
          <path
            d="M 357.27 160.14 A 138 138 0 1 0 357.27 351.86"
            stroke={url('trunk')}
            strokeWidth="24"
            strokeLinecap="round"
          />

          <circle cx="120" cy="256" r="22" fill="#101116" stroke="#F4F3F7" strokeWidth="7" />
          <circle cx="120" cy="256" r="6.5" fill="#F4F3F7" />

          <circle cx="238" cy="178" r="15" fill="#101116" stroke="#E8789B" strokeWidth="6" />
          <circle cx="238" cy="178" r="4.8" fill="#FBE0EA" />

          <circle cx="238" cy="334" r="13" fill="#101116" stroke="#9A9BA8" strokeWidth="5" />
          <circle cx="238" cy="334" r="4" fill="#D8D6DF" />

          <circle cx="357.27" cy="160.14" r="24" fill="#101116" stroke="#E8789B" strokeWidth="7.5" />
          <circle cx="357.27" cy="160.14" r="8.5" fill="#FBE0EA" />

          <circle cx="357.27" cy="351.86" r="22" fill="#101116" stroke="#EAE8F0" strokeWidth="7" />
          <circle cx="357.27" cy="351.86" r="7.5" fill="#E8789B" />
        </>
      )}

      {variant === 'prism' && (
        <>
          <defs>
            <linearGradient id={id('bg')} x1="48" y1="16" x2="464" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#1E1B24" />
              <stop offset="48%" stopColor="#121017" />
              <stop offset="100%" stopColor="#0A090E" />
            </linearGradient>
            <radialGradient id={id('sheen')} cx="256" cy="20" r="238" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFF5F8" stopOpacity="0.09" />
              <stop offset="52%" stopColor="#FFF5F8" stopOpacity="0.02" />
              <stop offset="100%" stopColor="#FFF5F8" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={id('caustic-top')} cx="250" cy="126" r="228" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.18" />
              <stop offset="54%" stopColor="#CC4577" stopOpacity="0.05" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={id('caustic-bot')} cx="272" cy="390" r="230" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#7A2246" stopOpacity="0.28" />
              <stop offset="55%" stopColor="#4A172D" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#4A172D" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('rim')} x1="256" y1="16" x2="256" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.24" />
              <stop offset="30%" stopColor="#F5A6BE" stopOpacity="0.24" />
              <stop offset="72%" stopColor="#CC4577" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.06" />
            </linearGradient>
            <linearGradient id={id('f1')} x1="236" y1="98" x2="378" y2="202" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FBE0EA" />
              <stop offset="48%" stopColor="#F5A6BE" />
              <stop offset="100%" stopColor="#E8789B" />
            </linearGradient>
            <linearGradient id={id('f2')} x1="236" y1="98" x2="122" y2="214" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="54%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <linearGradient id={id('f3')} x1="122" y1="180" x2="198" y2="332" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#DC5E8C" />
              <stop offset="54%" stopColor="#C23E70" />
              <stop offset="100%" stopColor="#962954" />
            </linearGradient>
            <linearGradient id={id('f4')} x1="122" y1="298" x2="246" y2="414" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#962954" />
              <stop offset="56%" stopColor="#7A2246" />
              <stop offset="100%" stopColor="#4A172D" />
            </linearGradient>
            <linearGradient id={id('f5')} x1="236" y1="414" x2="378" y2="310" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#A62D5B" />
              <stop offset="52%" stopColor="#DD6390" />
              <stop offset="100%" stopColor="#F5A6BE" />
            </linearGradient>
            <linearGradient id={id('edge')} x1="122" y1="98" x2="378" y2="414" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFF5F8" stopOpacity="0.72" />
              <stop offset="48%" stopColor="#F5A6BE" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#FBE0EA" stopOpacity="0.52" />
            </linearGradient>
            <linearGradient id={id('spark-l')} x1="270" y1="224" x2="298" y2="288" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFF2F7" />
              <stop offset="55%" stopColor="#F5A6BE" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <linearGradient id={id('spark-r')} x1="298" y1="224" x2="326" y2="288" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="55%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#8C244D" />
            </linearGradient>
            <clipPath id={id('clip')}>
              <rect x="16" y="16" width="480" height="480" rx="116" />
            </clipPath>
          </defs>

          <g clipPath={url('clip')}>
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('bg')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('caustic-top')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('caustic-bot')} />
            <rect x="16" y="16" width="480" height="480" rx="116" fill={url('sheen')} />
          </g>
          <rect x="17" y="17" width="478" height="478" rx="115" stroke={url('rim')} strokeWidth="2" />

          <path
            d="M 382 146 L 240 106 L 126 188 L 126 340 L 240 422 L 382 382 L 352 318 L 250 346 L 202 306 L 202 222 L 250 182 L 352 210 Z"
            fill="#050307"
            fillOpacity="0.56"
          />

          <polygon points="122,332 236,414 246,338 198,298" fill={url('f4')} />
          <polygon points="236,414 378,374 348,310 246,338" fill={url('f5')} />
          <polygon points="122,180 198,214 198,298 122,332" fill={url('f3')} />
          <polygon points="236,98 246,174 198,214 122,180" fill={url('f2')} />
          <polygon points="236,98 378,138 348,202 246,174" fill={url('f1')} />

          <polygon points="236,98 314,120 246,174" fill="#FFF5F8" fillOpacity="0.24" />
          <polygon points="122,180 198,214 122,260" fill="#FFF5F8" fillOpacity="0.12" />
          <polygon points="246,338 348,310 378,374" fill="#FFF5F8" fillOpacity="0.14" />

          <g stroke="#FFF2F7" strokeLinecap="round" strokeWidth="2">
            <line x1="236" y1="98" x2="246" y2="174" strokeOpacity="0.72" />
            <line x1="122" y1="180" x2="198" y2="214" strokeOpacity="0.50" />
            <line x1="122" y1="332" x2="198" y2="298" strokeOpacity="0.34" />
            <line x1="236" y1="414" x2="246" y2="338" strokeOpacity="0.46" />
          </g>

          <path
            d="M 378 138 L 236 98 L 122 180 L 122 332 L 236 414 L 378 374 L 348 310 L 246 338 L 198 298 L 198 214 L 246 174 L 348 202 Z"
            stroke={url('edge')}
            strokeWidth="2"
            strokeLinejoin="round"
          />

          <polygon points="298,224 298,288 270,256" fill={url('spark-l')} />
          <polygon points="298,224 326,256 298,288" fill={url('spark-r')} />
          <polygon points="298,224 326,256 298,256" fill="#FFF5F8" fillOpacity="0.30" />
          <polygon points="298,224 326,256 298,288 270,256" stroke="#FFF5F8" strokeOpacity="0.55" strokeWidth="1.5" strokeLinejoin="round" />
        </>
      )}

      {variant === 'terminal' && (
        <>
          <defs>
            <linearGradient id={id('chassis')} x1="48" y1="16" x2="464" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#21222B" />
              <stop offset="48%" stopColor="#14151C" />
              <stop offset="100%" stopColor="#0B0C10" />
            </linearGradient>
            <linearGradient id={id('rim')} x1="64" y1="16" x2="448" y2="496" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.16" />
              <stop offset="46%" stopColor="#E8789B" stopOpacity="0.20" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.06" />
            </linearGradient>
            <linearGradient id={id('screen')} x1="256" y1="44" x2="256" y2="468" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#13141A" />
              <stop offset="100%" stopColor="#0C0D12" />
            </linearGradient>
            <radialGradient id={id('cursor-glow')} cx="306" cy="222" r="88" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E8789B" stopOpacity="0.26" />
              <stop offset="52%" stopColor="#CC4577" stopOpacity="0.07" />
              <stop offset="100%" stopColor="#CC4577" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('ivory')} x1="116" y1="174" x2="262" y2="270" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F4F3F7" />
              <stop offset="100%" stopColor="#D8D6DF" />
            </linearGradient>
            <linearGradient id={id('cursor')} x1="282" y1="176" x2="332" y2="268" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F5A6BE" />
              <stop offset="48%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#CC4577" />
            </linearGradient>
            <linearGradient id={id('bar1')} x1="114" y1="321" x2="328" y2="321" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#D8D6DF" />
              <stop offset="100%" stopColor="#F4F3F7" />
            </linearGradient>
            <linearGradient id={id('bar2')} x1="114" y1="357" x2="360" y2="357" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#CC4577" />
              <stop offset="55%" stopColor="#E8789B" />
              <stop offset="100%" stopColor="#F5A6BE" />
            </linearGradient>
            <linearGradient id={id('bar3')} x1="114" y1="393" x2="362" y2="393" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#6B2D47" />
              <stop offset="58%" stopColor="#9B4A6A" />
              <stop offset="100%" stopColor="#B96586" />
            </linearGradient>
            <clipPath id={id('clip')}>
              <rect x="44" y="44" width="424" height="424" rx="88" />
            </clipPath>
          </defs>

          <rect x="16" y="16" width="480" height="480" rx="116" fill={url('chassis')} />
          <rect x="16.75" y="16.75" width="478.5" height="478.5" rx="115.25" stroke={url('rim')} strokeWidth="1.5" />

          <g clipPath={url('clip')}>
            <rect x="44" y="44" width="424" height="424" rx="88" fill={url('screen')} />
            <circle cx="306" cy="222" r="88" fill={url('cursor-glow')} />
            <rect x="44" y="44" width="424" height="82" fill="#FFFFFF" fillOpacity="0.025" />
            <line x1="44" y1="126" x2="468" y2="126" stroke="#FFFFFF" strokeOpacity="0.075" strokeWidth="1.5" />
          </g>
          <rect x="44.75" y="44.75" width="422.5" height="422.5" rx="87.25" stroke="#FFFFFF" strokeOpacity="0.09" strokeWidth="1.5" />

          <circle cx="118" cy="91" r="8.5" fill="#FFFFFF" fillOpacity="0.16" />
          <circle cx="146" cy="91" r="8.5" fill="#FFFFFF" fillOpacity="0.16" />
          <circle cx="174" cy="91" r="8.5" fill="#E8789B" fillOpacity="0.88" />

          <rect x="330" y="81" width="68" height="20" rx="10" fill="#E8789B" fillOpacity="0.11" stroke="#E8789B" strokeOpacity="0.30" strokeWidth="1.5" />
          <circle cx="345" cy="91" r="4" fill="#E8789B" />
          <rect x="355" y="88.75" width="30" height="4.5" rx="2.25" fill="#E8789B" fillOpacity="0.52" />

          <path d="M 118 176 L 180 222 L 118 268" stroke={url('ivory')} strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
          <rect x="200" y="248" width="62" height="20" rx="7" fill={url('ivory')} />

          <rect x="282" y="176" width="48" height="92" rx="10" fill={url('cursor')} />
          <rect x="282.75" y="176.75" width="46.5" height="90.5" rx="9.25" stroke="#FFF5F8" strokeOpacity="0.22" strokeWidth="1.5" />

          <rect x="114" y="312" width="284" height="18" rx="9" fill="#FFFFFF" fillOpacity="0.06" />
          <rect x="114" y="312" width="214" height="18" rx="9" fill={url('bar1')} />
          <circle cx="345" cy="321" r="5" fill="#F4F3F7" fillOpacity="0.85" />

          <rect x="114" y="348" width="284" height="18" rx="9" fill="#FFFFFF" fillOpacity="0.06" />
          <rect x="114" y="348" width="156" height="18" rx="9" fill={url('bar2')} />
          <rect x="282" y="348" width="76" height="18" rx="9" fill={url('bar2')} fillOpacity="0.86" />

          <rect x="114" y="384" width="284" height="18" rx="9" fill="#FFFFFF" fillOpacity="0.06" />
          <rect x="114" y="384" width="248" height="18" rx="9" fill={url('bar3')} />
        </>
      )}
    </svg>
  );
}

export default CrewLogo;
