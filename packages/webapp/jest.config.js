/** @type {import('jest').Config} */
const config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@auth/pg-adapter$': '<rootDir>/node_modules/@auth/pg-adapter/index.js',
  },
  modulePathIgnorePatterns: ['<rootDir>/dist/', '<rootDir>/.next/'],
  // Compile the ESM-only verifier and PostgreSQL adapter to CommonJS for Jest.
  transformIgnorePatterns: [
    '/node_modules/.pnpm/(?!jose@|@auth\\+pg-adapter@)',
    '/node_modules/(?!\\.pnpm/|jose/|@auth/pg-adapter/)',
  ],
  transform: {
    '^.+/jose/dist/.+\\.js$': '<rootDir>/jest.esm-transform.js',
    '^.+/@auth/pg-adapter/index\\.js$': '<rootDir>/jest.esm-transform.js',
    '^.+\\.tsx?$': ['ts-jest', {
      tsconfig: {
        module: 'commonjs',
        moduleResolution: 'node',
        esModuleInterop: true,
        resolveJsonModule: true,
        strict: true,
        jsx: 'react-jsx',
        paths: {
          '@/*': ['./src/*'],
        },
      },
    }],
  },
  testMatch: ['**/*.test.ts', '**/*.test.tsx'],
};

module.exports = config;
