// 源自 ktr/template/components/KkkLogo.tsx，改 ktr 那份时需同步改这份
import type React from 'react'

/**
 * KkkLogo 组件的属性
 */
interface KkkLogoProps {
  /** SVG 元素本体的类名（调用方用它决定尺寸，例如 `w-auto h-18`） */
  className?: string
  /**
   * 墨迹颜色。写到 `style={{ color }}`，配合三段 path 的 `fill="currentColor"` 生效。
   * 缺省时继承父级的 `currentColor`（页脚里就是 `text-foreground`）。
   */
  color?: string
  /** 覆写裁过墨迹的 viewBox；只给要与上游几何逐像素对齐的调用点用，它们传上游的 `0 0 230 221` */
  viewBox?: string
}

/**
 * kkk 插件的矢量品牌图（三段 path 的 k 字形）。
 */
export const KkkLogo: React.FC<KkkLogoProps> = ({ className, color, viewBox = '28.5 21.4 178.3 178.3' }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox={viewBox} className={className} style={{ color }}>
    <path
      d="M132.75,87.37l-53.72-53.37c-4.66-4.63-1.38-12.58,5.18-12.58h115.13c6.57,0,9.84,7.95,5.18,12.58l-53.72,53.37c-4.99,4.96-13.06,4.96-18.05,0Z"
      fill="currentColor"
    />
    <path
      d="M28.49,186.89l.03-51.42c-.02-6.57,7.92-9.87,12.56-5.23l57.02,57.02c4.64,4.64,1.34,12.41-5.23,12.39h-51.42c-7.04-.02-12.94-5.72-12.96-12.76Z"
      fill="currentColor"
    />
    <path
      d="M41.54,23.68l163.04,163.05c4.78,4.78,1.39,12.95-5.36,12.94h-47.88c-9.69,0-18.99-3.86-25.84-10.71L39.3,102.75c-6.85-6.85-10.7-16.15-10.7-25.84V29.04c0-6.76,8.16-10.14,12.94-5.36Z"
      fill="currentColor"
    />
  </svg>
)
