/* eslint-disable @next/next/no-img-element */
import { JOB_META, JobRole } from './JobMeta';

type CharacterAvatarProps = {
  role: JobRole;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  title?: string;
  /** Hide from assistive tech and tooltips when a visible text label sits beside it. */
  decorative?: boolean;
};

export default function CharacterAvatar({ role, size = 'md', title, decorative }: CharacterAvatarProps) {
  const meta = JOB_META[role];
  const label = title ?? meta.zh;
  const classes = ['job-char', role, size !== 'md' ? size : null].filter(Boolean).join(' ');
  return (
    <div className={classes} title={decorative ? undefined : label}>
      <img src={meta.image} alt={decorative ? '' : label} draggable={false} />
    </div>
  );
}
