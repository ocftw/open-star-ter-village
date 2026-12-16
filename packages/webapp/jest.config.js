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
  // Compile the ESM-only verifier, PostgreSQL adapter and Auth.js (with its
  // ESM dependencies, for the session-path test) to CommonJS for Jest.
  transformIgnorePatterns: [
    '/node_modules/.pnpm/(?!jose@|@auth\\+pg-adapter@|@auth\\+core@|next-auth@|oauth4webapi@|@panva\\+hkdf@|preact@|preact-render-to-string@)',
    '/node_modules/(?!\\.pnpm/|jose/|@auth/pg-adapter/|@auth/core/|next-auth/|oauth4webapi/|@panva/hkdf/|preact/|preact-render-to-string/)',
  ],
  transform: {
    '^.+/jose/dist/.+\\.js$': '<rootDir>/jest.esm-transform.js',
    '^.+/@auth/pg-adapter/index\\.js$': '<rootDir>/jest.esm-transform.js',
    '^.+/node_modules/(@auth/core|next-auth|oauth4webapi|@panva/hkdf|preact|preact-render-to-string)/.+\\.js$': '<rootDir>/jest.esm-transform.js',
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
