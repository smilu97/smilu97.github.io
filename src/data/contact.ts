export type ContactLinkId = 'github' | 'linkedin' | 'twitter' | 'email';

export interface ContactLink {
  id: ContactLinkId;
  label: string;
  href: string;
  external: boolean;
  title?: string;
}

export const AUTHOR_EMAIL = 'smilup2244@gmail.com';
export const AUTHOR_EMAIL_HREF = `mailto:${AUTHOR_EMAIL}`;

export const CONTACT_LINKS: readonly ContactLink[] = [
  {
    id: 'github',
    label: 'GitHub',
    href: 'https://github.com/smilu97',
    external: true,
  },
  {
    id: 'linkedin',
    label: 'LinkedIn',
    href: 'https://www.linkedin.com/in/%EC%98%81%EC%A7%84-%EA%B9%80-301144136/',
    external: true,
  },
  {
    id: 'twitter',
    label: 'Twitter',
    href: 'https://twitter.com/smilu97',
    external: true,
  },
  {
    id: 'email',
    label: 'Email',
    href: AUTHOR_EMAIL_HREF,
    external: false,
    title: AUTHOR_EMAIL,
  },
] as const;

export const SOCIAL_SAME_AS: readonly string[] = CONTACT_LINKS
  .filter((link) => link.external)
  .map((link) => link.href);
