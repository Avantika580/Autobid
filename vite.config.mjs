import { defineConfig } from "vite";
import tailwind from "tailwindcss";
export default defineConfig({
  publicDir: false,
  base:"/ui/",
  css: { postcss: { plugins: [tailwind({content:["./public/*.html","./ui/*.tsx"]})] } },
  build: {
    outDir:"public/ui",emptyOutDir:true,cssCodeSplit:false,
    rollupOptions:{input:"ui/main.tsx",output:{entryFileNames:"app.js",assetFileNames:"[name][extname]"}}
  }
});
