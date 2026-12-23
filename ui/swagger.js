// Starts the API page (services/ui/swaggerPage.ts), in a file because that page allows no script of its own.
// Earlier releases kept a token typed in here in the browser's storage, for good: it goes. Now it lasts as long as the page
try { localStorage.removeItem('authorized') } catch { /* storage turned off */ }
SwaggerUIBundle({
  url: '/swagger.json', dom_id: '#ui', deepLinking: true, layout: 'BaseLayout', persistAuthorization: false,
  // No badge from validator.swagger.io: it would be sent this server's address
  validatorUrl: null,
})
