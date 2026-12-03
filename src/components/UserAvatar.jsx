import { useState, useEffect } from 'react';
import { getAvatarInitials } from '../lib/avatarUtils';

/**
 * Circular user avatar image with broken-image recovery to 1-2 uppercase initials.
 */
export default function UserAvatar({
  src,
  name,
  fallbackInitial = 'U',
  initialsClassName = 'leading-none select-none',
}) {
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [src]);

  const initials = getAvatarInitials(name, fallbackInitial);

  if (src && !imgError) {
    return (
      <img
        src={src}
        alt=""
        onError={() => setImgError(true)}
        className="w-full h-full object-cover"
      />
    );
  }

  return (
    <span className={initialsClassName} aria-label={name || 'User avatar'}>
      {initials}
    </span>
  );
}
