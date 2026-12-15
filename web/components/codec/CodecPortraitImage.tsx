"use client";

import { useState } from "react";
import styles from "./codecPortraitImage.module.css";
import { NeutralPortrait } from "./NeutralPortrait";

interface PortraitImageProps {
  src: string;
  className: string;
  motion?: { pack_id: string; pack_version: string };
  onLoad: () => void;
  onError: () => void;
}

interface Frame {
  current: string;
  previous?: string;
}

/** A change of character must never carry the previous agent's face across. */
export function CodecPortraitImage(props: PortraitImageProps) {
  const pack = props.src.slice(0, props.src.lastIndexOf("/"));
  return <PortraitFrames key={pack} {...props} />;
}

function PortraitFrames({ src, motion, className, onLoad, onError }: PortraitImageProps) {
  const [loaded, setLoaded] = useState<Frame | null>(null);
  const ready = loaded?.current === src;
  const cover = ready ? loaded.previous : loaded?.current;

  // Keep the loaded image above the incoming request until it actually loads.
  // Key the request separately so reversing a wipe requests the right frame
  // even if the outgoing image is still mounted. Versioned art is immutable.
  return (
    <>
      {/* biome-ignore lint/performance/noImgElement: local, versioned WebP pack artwork */}
      <img
        key={src}
        src={src}
        alt=""
        width={512}
        height={512}
        className={className}
        onError={onError}
        onLoad={() => {
          const animate =
            loaded &&
            !ready &&
            loaded.current.split("?")[0] !== src.split("?")[0] &&
            document.visibilityState === "visible" &&
            window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
          setLoaded({ current: src, previous: animate ? loaded.current : undefined });
          onLoad();
        }}
      />
      {ready && motion && (
        <NeutralPortrait id={motion.pack_id} version={motion.pack_version} src={src} />
      )}
      {cover && (
        <span
          key={`cover:${cover}`}
          className={styles.cover}
          data-reveal={ready}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && ready) setLoaded({ current: src });
          }}
        >
          {/* biome-ignore lint/performance/noImgElement: reuse the exact cached source */}
          <img src={cover} className={className} alt="" width={512} height={512} />
        </span>
      )}
    </>
  );
}
