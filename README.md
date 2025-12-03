The project uses SQLite through the sqlite3 npm package; normally no separate SQLite install is required because the package includes binaries, but if npm install fails with native build errors you may need Windows build tools:
Install Visual Studio Build Tools or run: npm install --global windows-build-tools (older method) or install the C++ build workload via Visual Studio Installer.
nodemon is a devDependency — using npx nodemon server.js avoids a global install. 
