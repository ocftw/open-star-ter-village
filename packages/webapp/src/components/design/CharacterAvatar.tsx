/* eslint-disable @next/next/no-img-element */
import { JOB_META, JobRole } from './JobMeta';

type CharacterAvatarProps = {
  role: JobRole;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  title?: string;
};

export default function CharacterAvatar({ role, size = 'md', title }: CharacterAvatarProps) {
  const meta = JOB_META[role];
  const label = title ?? meta.zh;
  const classes = ['job-char', role, size !== 'md' ? size : null].filter(Boolean).join(' ');
  return (
    <div className={classes} title={label}>
      <img src={meta.image} alt={label} draggable={false} />
    </div>
  );
}
