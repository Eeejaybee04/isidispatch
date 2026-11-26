/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: { DEFAULT: '#103C2E', 50: '#E8F1ED', 100: '#CFE3DA', 600: '#13734D', 700: '#0F5C3E', 800: '#103C2E', 900: '#0A2A20' },
        ink: '#17211D',
        canvas: '#F5F7F6',
      },
      fontFamily: { sans: ['Inter', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'] },
    },
  },
  plugins: [],
};
