import { useState } from "react";
import { fileUrl, type ImageRef, uploadImage } from "../../images.ts";
import { toast } from "../../motion.tsx";

/** 解答题的照片：选好就上传（和练习、错题重做一样），最多 6 张 */
export function usePhotos(initial: ImageRef[] = []) {
  const [photos, setPhotos] = useState<ImageRef[]>(initial);
  const [uploading, setUploading] = useState(0);
  const add = async (files: File[]) => {
    const take = files.slice(0, Math.max(0, 6 - photos.length - uploading));
    if (!take.length) return;
    setUploading((n) => n + take.length);
    try {
      for (const f of take) {
        const ref = await uploadImage(f);
        setPhotos((p) => [...p, ref]);
        setUploading((n) => n - 1);
      }
    } catch (e) {
      toast(`图片没传上去：${(e as Error).message}`);
      setUploading(0);
    }
  };
  return { photos, setPhotos, uploading, add };
}

/** 选好的照片缩略图，每张右上角一个 × 去掉 */
export function PickedPhotos({
  photos,
  setPhotos,
}: {
  photos: ImageRef[];
  setPhotos: (f: (all: ImageRef[]) => ImageRef[]) => void;
}) {
  if (!photos.length) return null;
  return (
    <div className="shot pick-shot">
      {photos.map((p, i) => (
        <span key={p.path}>
          <img src={fileUrl(p.path)} alt="" />
          <button
            type="button"
            className="x"
            aria-label={`去掉第 ${i + 1} 张`}
            onClick={() => setPhotos((all) => all.filter((x) => x !== p))}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}
